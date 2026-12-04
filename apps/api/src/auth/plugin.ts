import { randomBytes } from "node:crypto";

import cookie from "@fastify/cookie";
import {
  CorrelationIdSchema,
  OrganizationIdSchema,
  RequestIdSchema,
  StaffMeResponseSchema,
  StaffClerkSessionInputSchema,
  StaffClerkSessionNavigationSchema,
  StaffSignupInputSchema,
  StaffStepUpNavigationSchema,
  isSchemaValue,
  type OrganizationId,
  type StaffSignupInput,
} from "@lead-agent/contracts";
import { requiresStaffBrowserMfa, type StaffWebAuthConfig } from "@lead-agent/config";
import {
  BrowserOidcCallbackInvalidError,
  type ClerkStaffSessionVerifier,
  type StaffBrowserOidcClient,
} from "@lead-agent/integrations";
import {
  AuthorizationDeniedError,
  BrowserAuthenticationTokenInvalidError,
  BrowserCsrfInvalidError,
  BrowserOriginNotAllowedError,
  ExternalIdentityDeniedError,
  ExternalIdentityUnmappedError,
  InvitationTokenInvalidError,
  MembershipLifecycleConflictError,
  MembershipLifecycleNotFoundError,
  MembershipLifecyclePermissionDeniedError,
  OidcCredentialInvalidError,
  OidcProviderUnavailableError,
  SessionAuthenticationRequiredError,
  authenticateValidatedExternalIdentity,
  createSessionAuthenticationEvidence,
  canonicalizeInvitationEmailTarget,
  hashInvitationToken,
  isFreshStepUp,
  hasPermission,
  requireAcceptableFetchMetadata,
  requireSessionBoundCsrf,
  requireTrustedStaffOrigin,
  resolveAuthorizationContext,
  resolveSafeReturnPath,
  BROWSER_AUTH_COOKIE_NAMES,
  BROWSER_AUTH_POLICY,
  SESSION_POLICY,
  type ApplicationSessionLifecycle,
  type AuthenticatedApplicationSession,
  type AuthorizationContext,
  type BrowserAuthEnvelopeProtector,
  type BrowserAuthTransaction,
  type CurrentMembershipAuthorizationResolver,
  type ExternalIdentityResolver,
  type InvitationAcceptanceResult,
  type MembershipLifecycleAuditContext,
  type SessionAuthenticationEvidence,
  type OidcIdentityVerifier,
  type ValidatedOidcIdentity,
  WidgetOriginInvalidError,
  WidgetRateLimitError,
  WidgetTokenInvalidError,
} from "@lead-agent/security";
import { WidgetApplicationError, WidgetManagementError } from "@lead-agent/application";
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";
import Fastify, { LogController } from "fastify";
import type { S22SessionProbe } from "../diagnostics/s22-connection-fault.js";
import { S22_CONNECTION_FAULT_HEADER } from "../diagnostics/s22-connection-fault-admission.js";

import {
  registerStaffConfiguration,
  StaffConfigurationHttpError,
  type StaffConfigurationDependencies,
} from "../configuration/plugin.js";
import {
  registerStaffConversationQueries,
  StaffConversationHttpError,
  type StaffConversationDependencies,
} from "../conversations/plugin.js";
import { registerWidgetRoutes, type WidgetDependencies } from "../widget/plugin.js";
import {
  registerStaffWidgetManagement,
  type StaffWidgetManagementDependencies,
} from "../widget/management-plugin.js";
import { registerStaffOperations, type StaffOperationsDependencies } from "../staff/plugin.js";
import {
  registerStaffS22WidgetCohort,
  type StaffS22WidgetCohortDependencies,
} from "../staff/s22-widget-cohort-plugin.js";
import {
  AnalyticsApplicationError,
  StaffOperationError,
  ThreadAutomationControlError,
  S22WidgetCohortError,
} from "@lead-agent/application";
import { registerStaffAnalytics, type StaffAnalyticsDependencies } from "../analytics/plugin.js";
import {
  registerStaffTelegramManagement,
  registerTelegramWebhook,
  telegramHttpProblem,
  type StaffTelegramDependencies,
  type TelegramWebhookDependencies,
} from "../telegram/plugin.js";
import {
  registerInstagramPublicRoutes,
  registerStaffInstagramManagement,
  instagramHttpProblem,
  type InstagramWebhookDependencies,
  type StaffInstagramDependencies,
} from "../instagram/plugin.js";

const STAFF_AUTH_PREFIX = "/v1/staff/auth";
const CSRF_HEADER = "x-csrf-token";
const COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60;
const MAX_INVITATION_TOKEN_LENGTH = 512;

type AuthCallbackStage =
  | "authorization_code_missing"
  | "external_identity_resolution"
  | "id_token_validation"
  | "invitation_proof_issuance"
  | "mfa_required"
  | "provider_authorization_error"
  | "session_issuance"
  | "signup_provisioning"
  | "state_mismatch"
  | "state_replay"
  | "token_exchange_or_oidc_response_validation"
  | "transaction_cookie_missing"
  | "transaction_envelope_invalid_or_expired";

type AuthCallbackRecovery = "denied" | "reauthenticate";

class StaffSignupValidationError extends Error {}

export const STAFF_AUTH_LOG_REDACTION_PATHS = Object.freeze([
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers.idempotency-key",
  "req.headers.x-csrf-token",
  "req.headers.x-telegram-bot-api-secret-token",
  "req.headers.x-hub-signature-256",
  "req.headers.x-s22-connection-fault",
  "res.headers.x-s22-connection-fault",
  "res.headers.set-cookie",
  "body.authorization_code",
  "body.invitation_token",
  "body.refresh_token",
  "body.access_token",
  "body.code",
  "body.state",
]);

export type InvitationAcceptanceBoundary = Readonly<{
  accept(
    input: Readonly<{
      audit: MembershipLifecycleAuditContext;
      identity: ValidatedOidcIdentity;
      organizationId: OrganizationId;
      token: string;
      verifiedEmailTarget: string;
    }>,
  ): Promise<InvitationAcceptanceResult>;
}>;

export type StaffAuthDependencies = Readonly<{
  authorizationResolver: CurrentMembershipAuthorizationResolver;
  config: StaffWebAuthConfig;
  envelopeProtector: BrowserAuthEnvelopeProtector;
  identityResolver: ExternalIdentityResolver;
  clerk?: ClerkStaffSessionVerifier;
  clerkStepUpEnabled?: boolean;
  clerkPreviewOnly?: boolean;
  clerkPreviewSignupSubject?: string;
  clerkOwnerLink?: Readonly<{
    organizationId: OrganizationId;
    link(
      owner: AuthorizationContext,
      identity: ValidatedOidcIdentity,
      audit: MembershipLifecycleAuditContext,
    ): Promise<void>;
  }>;
  invitationAcceptance: InvitationAcceptanceBoundary;
  oidcClient: StaffBrowserOidcClient;
  oidcVerifier: OidcIdentityVerifier;
  sessions: ApplicationSessionLifecycle;
  signup?: Readonly<{
    registerFirstOwner(
      input: Readonly<{
        audit: MembershipLifecycleAuditContext;
        details: StaffSignupInput;
        identity: ValidatedOidcIdentity;
      }>,
    ): Promise<OrganizationId>;
    resolveFirstOwnerWorkspace(identity: ValidatedOidcIdentity): Promise<OrganizationId | null>;
  }>;
  sessionConnectionProbe?: S22SessionProbe;
  clock?: () => Date;
}>;

export type ApiOptions = Readonly<{
  logger?: FastifyServerOptions["logger"];
  staffAuth?: StaffAuthDependencies;
  staffConfiguration?: StaffConfigurationDependencies;
  staffConversations?: StaffConversationDependencies;
  staffOperations?: StaffOperationsDependencies;
  staffAnalytics?: StaffAnalyticsDependencies;
  staffTelegram?: StaffTelegramDependencies;
  telegramWebhook?: TelegramWebhookDependencies;
  staffInstagram?: StaffInstagramDependencies;
  instagramWebhook?: InstagramWebhookDependencies;
  widget?: WidgetDependencies;
  staffWidgetManagement?: StaffWidgetManagementDependencies;
  staffS22WidgetCohort?: StaffS22WidgetCohortDependencies;
}>;

type SessionResolution = Readonly<{
  credential: Readonly<{ csrfSecret: string; expiresAt: Date; sessionToken: string }>;
  session: AuthenticatedApplicationSession;
}>;

const baseCookie = Object.freeze({
  path: "/",
  sameSite: "lax" as const,
  secure: true,
});

const clearSecurityCookies = (reply: FastifyReply): void => {
  for (const name of Object.values(BROWSER_AUTH_COOKIE_NAMES)) {
    reply.clearCookie(name, baseCookie);
  }
};

const countCookie = (header: string, name: string): number =>
  header
    .split(";")
    .map((entry) => entry.trimStart())
    .filter((entry) => entry.startsWith(name + "=")).length;

const rejectDuplicateSecurityCookies = (request: FastifyRequest): void => {
  const header = request.headers.cookie;
  if (header === undefined) return;
  if (Object.values(BROWSER_AUTH_COOKIE_NAMES).some((name) => countCookie(header, name) > 1)) {
    throw new BrowserAuthenticationTokenInvalidError();
  }
};

const setTransactionCookie = (reply: FastifyReply, value: string): void => {
  reply.setCookie(BROWSER_AUTH_COOKIE_NAMES.loginTransaction, value, {
    ...baseCookie,
    httpOnly: true,
    maxAge: BROWSER_AUTH_POLICY.loginTransactionLifetimeMilliseconds / 1_000,
  });
};

const setInvitationProofCookie = (reply: FastifyReply, value: string): void => {
  reply.setCookie(BROWSER_AUTH_COOKIE_NAMES.invitationProof, value, {
    ...baseCookie,
    httpOnly: true,
    maxAge: BROWSER_AUTH_POLICY.invitationProofLifetimeMilliseconds / 1_000,
  });
};

const setApplicationCookies = (
  reply: FastifyReply,
  protector: BrowserAuthEnvelopeProtector,
  issued: Readonly<{
    csrfSecret: string;
    session: AuthenticatedApplicationSession;
    sessionToken: string;
  }>,
  now: Date,
): void => {
  const maximumExpiry = now.getTime() + COOKIE_MAX_AGE_SECONDS * 1_000;
  const expiresAt = new Date(Math.min(issued.session.absoluteExpiresAt.getTime(), maximumExpiry));
  const maxAge = Math.max(1, Math.floor((expiresAt.getTime() - now.getTime()) / 1_000));
  const sealed = protector.sealSession({
    csrfSecret: issued.csrfSecret,
    expiresAt,
    sessionToken: issued.sessionToken,
  });
  reply.setCookie(BROWSER_AUTH_COOKIE_NAMES.session, sealed, {
    ...baseCookie,
    expires: expiresAt,
    httpOnly: true,
    maxAge,
  });
  reply.setCookie(BROWSER_AUTH_COOKIE_NAMES.csrf, issued.csrfSecret, {
    ...baseCookie,
    expires: expiresAt,
    httpOnly: false,
    maxAge,
  });
};

const requireObjectBody = (value: unknown): Readonly<Record<string, unknown>> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BrowserAuthenticationTokenInvalidError();
  }
  return value as Readonly<Record<string, unknown>>;
};

const requireInvitationToken = (value: unknown): string => {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_INVITATION_TOKEN_LENGTH) {
    throw new InvitationTokenInvalidError();
  }
  return value;
};

const invitationTokenDigest = (token: string): string => {
  const digest = hashInvitationToken(token);
  if (digest === undefined) throw new InvitationTokenInvalidError();
  return Buffer.from(digest).toString("base64url");
};

const equalDigest = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, "base64url");
  const rightBytes = Buffer.from(right, "base64url");
  return leftBytes.length === rightBytes.length && leftBytes.equals(rightBytes);
};

const authCallbackFailureCode = (stage: AuthCallbackStage, error: unknown): string => {
  if (error instanceof BrowserOidcCallbackInvalidError) return error.failure;
  if (error instanceof ExternalIdentityUnmappedError) return "external_identity_unmapped";
  if (error instanceof ExternalIdentityDeniedError) return "external_identity_denied";
  if (error instanceof OidcProviderUnavailableError) return "oidc_provider_unavailable";
  if (error instanceof SessionAuthenticationRequiredError && stage === "session_issuance") {
    return "session_issuance_rejected";
  }
  return stage;
};

const authCallbackRecovery = (error: unknown): AuthCallbackRecovery | null => {
  if (
    error instanceof BrowserAuthenticationTokenInvalidError ||
    error instanceof OidcCredentialInvalidError ||
    error instanceof SessionAuthenticationRequiredError
  ) {
    return "reauthenticate";
  }
  if (
    error instanceof ExternalIdentityDeniedError ||
    error instanceof ExternalIdentityUnmappedError
  ) {
    return "denied";
  }
  return null;
};

const isStaleBrowserSession = (error: unknown): boolean =>
  error instanceof BrowserAuthenticationTokenInvalidError ||
  error instanceof SessionAuthenticationRequiredError;

const staffAuthRecoveryPath = (
  returnPath: string,
  recovery: AuthCallbackRecovery,
  pilotOrganization?: OrganizationId,
): string => {
  const target = new URL(returnPath, "https://lead-agent.invalid");
  if (
    pilotOrganization !== undefined &&
    target.pathname === "/sign-in" &&
    target.searchParams.get("organization") === pilotOrganization &&
    target.searchParams.get("mode") === "link"
  ) {
    const query = new URLSearchParams({
      organization: pilotOrganization,
      mode: "link",
      auth: recovery,
    });
    return `/sign-in?${query.toString()}`;
  }
  if (target.pathname !== "/staff") {
    target.pathname = "/staff";
    target.search = "";
    target.hash = "";
  }
  target.searchParams.set("auth", recovery);
  return target.pathname + target.search + target.hash;
};

const createUuidV7 = (now: Date): string => {
  const bytes = randomBytes(16);
  const milliseconds = BigInt(now.getTime());
  for (let index = 0; index < 6; index += 1) {
    bytes[5 - index] = Number((milliseconds >> BigInt(index * 8)) & 0xffn);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return (
    hex.slice(0, 8) +
    "-" +
    hex.slice(8, 12) +
    "-" +
    hex.slice(12, 16) +
    "-" +
    hex.slice(16, 20) +
    "-" +
    hex.slice(20)
  );
};

const createAuditContext = (
  request: FastifyRequest,
  now: Date,
): MembershipLifecycleAuditContext => {
  const candidateRequestId = "request:" + request.id;
  if (!isSchemaValue(RequestIdSchema, candidateRequestId)) {
    throw new TypeError("Fastify request identifier is invalid");
  }
  const correlation = createUuidV7(now);
  if (!isSchemaValue(CorrelationIdSchema, correlation)) {
    throw new TypeError("Correlation identifier generation failed");
  }
  return Object.freeze({
    correlationId: correlation,
    requestId: candidateRequestId,
  });
};

const verifyClerkRequest = (request: FastifyRequest, clerk: ClerkStaffSessionVerifier) => {
  const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_.-]+)$/u)?.[1];
  if (token === undefined) throw new OidcCredentialInvalidError();
  return clerk.verify(token);
};

const safeProblem = (request: FastifyRequest, error: unknown) => {
  let code = "internal_error";
  let status = 500;
  const stepUpRequired = error instanceof StaffOperationError && error.code === "step_up_required";
  if (
    error instanceof SessionAuthenticationRequiredError ||
    error instanceof ExternalIdentityDeniedError ||
    error instanceof ExternalIdentityUnmappedError
  ) {
    code = "authentication_required";
    status = 401;
  } else if (
    error instanceof BrowserAuthenticationTokenInvalidError ||
    error instanceof OidcCredentialInvalidError ||
    error instanceof InvitationTokenInvalidError
  ) {
    code = "token_invalid";
    status = 401;
  } else if (error instanceof BrowserOriginNotAllowedError) {
    code = "origin_not_allowed";
    status = 403;
  } else if (error instanceof BrowserCsrfInvalidError) {
    code = "csrf_invalid";
    status = 403;
  } else if (
    error instanceof AuthorizationDeniedError ||
    error instanceof MembershipLifecyclePermissionDeniedError
  ) {
    code = "permission_denied";
    status = 403;
  } else if (error instanceof MembershipLifecycleNotFoundError) {
    code = "resource_not_found";
    status = 404;
  } else if (error instanceof MembershipLifecycleConflictError) {
    code = "version_conflict";
    status = 409;
  } else if (error instanceof OidcProviderUnavailableError) {
    code = "dependency_unavailable";
    status = 503;
  } else if (error instanceof StaffConfigurationHttpError) {
    code = error.code;
    status =
      error.code === "validation_failed"
        ? 400
        : error.code === "permission_denied"
          ? 403
          : error.code === "resource_not_found"
            ? 404
            : error.code === "version_conflict" || error.code === "idempotency_conflict"
              ? 409
              : error.code === "business_rule_failed"
                ? 422
                : 429;
  } else if (error instanceof StaffOperationError) {
    code = stepUpRequired ? "permission_denied" : error.code;
    status =
      error.code === "permission_denied" || error.code === "step_up_required"
        ? 403
        : error.code === "resource_not_found"
          ? 404
          : error.code === "validation_failed"
            ? 400
            : error.code === "business_rule_failed"
              ? 422
              : 409;
  } else if (error instanceof ThreadAutomationControlError) {
    code = error.code;
    status =
      error.code === "permission_denied"
        ? 403
        : error.code === "resource_not_found"
          ? 404
          : error.code === "validation_failed"
            ? 400
            : 409;
  } else if (error instanceof S22WidgetCohortError) {
    code =
      error.code === "selection_conflict" || error.code === "cohort_blocked"
        ? "version_conflict"
        : error.code === "unavailable"
          ? "dependency_unavailable"
          : error.code;
    status =
      error.code === "permission_denied"
        ? 403
        : error.code === "validation_failed"
          ? 400
          : error.code === "unavailable"
            ? 503
            : 409;
  } else if (error instanceof AnalyticsApplicationError) {
    code = error.code;
    status = error.code === "permission_denied" ? 403 : 400;
  } else if (error instanceof StaffConversationHttpError) {
    code = error.code;
    status =
      error.code === "validation_failed"
        ? 400
        : error.code === "permission_denied"
          ? 403
          : error.code === "resource_not_found"
            ? 404
            : 500;
  } else if (telegramHttpProblem(error) !== null) {
    const telegramProblem = telegramHttpProblem(error)!;
    code = telegramProblem.code;
    status = telegramProblem.status;
  } else if (instagramHttpProblem(error) !== null) {
    const instagramProblem = instagramHttpProblem(error)!;
    code = instagramProblem.code;
    status = instagramProblem.status;
  } else if (error instanceof WidgetOriginInvalidError) {
    code = "origin_not_allowed";
    status = 403;
  } else if (error instanceof WidgetTokenInvalidError) {
    code = "token_invalid";
    status = 401;
  } else if (error instanceof WidgetRateLimitError) {
    code = "rate_limited";
    status = 429;
  } else if (error instanceof WidgetManagementError) {
    code = error.code;
    status = error.code === "permission_denied" ? 403 : 400;
  } else if (error instanceof WidgetApplicationError) {
    code = error.code === "channel_unavailable" ? "resource_not_found" : error.code;
    status =
      code === "validation_failed"
        ? 400
        : code === "resource_not_found"
          ? 404
          : code === "idempotency_conflict"
            ? 409
            : 422;
  } else if (error instanceof StaffSignupValidationError) {
    code = "validation_failed";
    status = 400;
  } else if (
    typeof error === "object" &&
    error !== null &&
    Array.isArray(Reflect.get(error, "validation"))
  ) {
    code = "validation_failed";
    status = 400;
  } else if (
    typeof error === "object" &&
    error !== null &&
    typeof Reflect.get(error, "code") === "string" &&
    String(Reflect.get(error, "code")).startsWith("FST_ERR_CTP_")
  ) {
    code = "request_malformed";
    status = 400;
  }
  const requestId = "request:" + request.id;
  return {
    body: {
      code,
      detail:
        status >= 500
          ? "Authentication service is temporarily unavailable"
          : stepUpRequired
            ? "Fresh MFA is required for offline customer confirmation"
            : "Request denied",
      instance: request.url.split("?", 1)[0],
      request_id: requestId,
      status,
      title: status >= 500 ? "Service unavailable" : "Request denied",
      type: "https://lead-agent.invalid/problems/" + (stepUpRequired ? "step_up_required" : code),
    },
    status,
  };
};

const requireMutationBrowserProof = (request: FastifyRequest, config: StaffWebAuthConfig): void => {
  requireTrustedStaffOrigin(request.headers.origin, config.staffAllowedOrigins);
  requireAcceptableFetchMetadata(request.headers["sec-fetch-site"]);
};

const registerStaffAuth = async (
  api: FastifyInstance,
  dependencies: StaffAuthDependencies,
  staffConfiguration?: StaffConfigurationDependencies,
  staffConversations?: StaffConversationDependencies,
  staffTelegram?: StaffTelegramDependencies,
  staffInstagram?: StaffInstagramDependencies,
  staffOperations?: StaffOperationsDependencies,
  staffAnalytics?: StaffAnalyticsDependencies,
  staffWidgetManagement?: StaffWidgetManagementDependencies,
  staffS22WidgetCohort?: StaffS22WidgetCohortDependencies,
): Promise<void> => {
  await api.register(cookie);
  const clock = dependencies.clock ?? (() => new Date());
  const usedStates = new Map<string, number>();

  const removeExpiredStates = (now: Date): void => {
    for (const [state, expiresAt] of usedStates) {
      if (expiresAt <= now.getTime()) usedStates.delete(state);
    }
  };

  const consumeState = (state: string, now: Date): void => {
    removeExpiredStates(now);
    if (usedStates.has(state)) throw new BrowserAuthenticationTokenInvalidError();
    usedStates.set(state, now.getTime() + BROWSER_AUTH_POLICY.loginTransactionLifetimeMilliseconds);
  };

  const resolveSession = async (
    request: FastifyRequest,
    reply: FastifyReply,
    rotateWhenDue = true,
    scopedResolver?: (token: string) => Promise<AuthenticatedApplicationSession>,
  ): Promise<SessionResolution> => {
    try {
      rejectDuplicateSecurityCookies(request);
      const now = clock();
      const sealed = request.cookies[BROWSER_AUTH_COOKIE_NAMES.session];
      if (sealed === undefined) throw new SessionAuthenticationRequiredError();
      const credential = dependencies.envelopeProtector.openSession(sealed, now);
      const session =
        scopedResolver === undefined
          ? await dependencies.sessions.resolveSession(credential.sessionToken)
          : await scopedResolver(credential.sessionToken);
      if (rotateWhenDue && session.rotationDue) {
        const issued = await dependencies.sessions.rotateSession(credential.sessionToken);
        setApplicationCookies(reply, dependencies.envelopeProtector, issued, now);
        return Object.freeze({
          credential: Object.freeze({
            csrfSecret: issued.csrfSecret,
            expiresAt: issued.session.absoluteExpiresAt,
            sessionToken: issued.sessionToken,
          }),
          session: issued.session,
        });
      }
      return Object.freeze({ credential, session });
    } catch (error) {
      if (isStaleBrowserSession(error)) clearSecurityCookies(reply);
      throw error;
    }
  };

  const requireMutationSession = async (
    request: FastifyRequest,
    reply: FastifyReply,
    rotateWhenDue = true,
  ): Promise<SessionResolution> => {
    const resolved = await resolveSession(request, reply, false);
    requireMutationBrowserProof(request, dependencies.config);
    requireSessionBoundCsrf(
      request.headers[CSRF_HEADER],
      request.cookies[BROWSER_AUTH_COOKIE_NAMES.csrf],
      resolved.credential.csrfSecret,
    );
    if (!rotateWhenDue || !resolved.session.rotationDue) return resolved;
    const issued = await dependencies.sessions.rotateSession(resolved.credential.sessionToken);
    setApplicationCookies(reply, dependencies.envelopeProtector, issued, clock());
    return Object.freeze({
      credential: Object.freeze({
        csrfSecret: issued.csrfSecret,
        expiresAt: issued.session.absoluteExpiresAt,
        sessionToken: issued.sessionToken,
      }),
      session: issued.session,
    });
  };

  api.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/v1/staff/") && !request.url.startsWith("/v2/staff/")) return;
    const origin = request.headers.origin;
    if (origin !== undefined) {
      const trusted = requireTrustedStaffOrigin(origin, dependencies.config.staffAllowedOrigins);
      reply.header("access-control-allow-origin", trusted);
      reply.header("access-control-allow-credentials", "true");
      reply.header("vary", "Origin");
    }
    if (request.method === "OPTIONS") {
      if (origin === undefined) throw new BrowserOriginNotAllowedError();
      reply.header("access-control-allow-methods", "GET, HEAD, POST, PUT, PATCH");
      reply.header(
        "access-control-allow-headers",
        "Content-Type, X-CSRF-Token, X-Organization-Context, X-Request-Id, If-Match, Idempotency-Key",
      );
      await reply.code(204).send();
    }
  });

  api.options("/v1/staff/*", async (_request, reply) => reply.code(204).send());
  for (const path of [
    "/v2/staff/contacts/:id",
    "/v2/staff/conversations",
    "/v2/staff/conversations/:id",
  ]) {
    api.options(path, async (_request, reply) => reply.code(204).send());
  }

  api.setErrorHandler((error, request, reply) => {
    if (request.url.startsWith(STAFF_AUTH_PREFIX + "/callback")) {
      reply.clearCookie(BROWSER_AUTH_COOKIE_NAMES.loginTransaction, baseCookie);
    }
    const problem = safeProblem(request, error);
    if (error instanceof WidgetRateLimitError) {
      reply.header("retry-after", String(error.retryAfterSeconds));
    }
    void reply.type("application/problem+json").code(problem.status).send(problem.body);
  });

  const begin = async (
    purpose: BrowserAuthTransaction["purpose"],
    returnPath: string,
    reply: FastifyReply,
    binding: Readonly<{
      expectedSessionId?: string;
      expectedUserId?: AuthenticatedApplicationSession["userId"];
      invitationOrganizationId?: OrganizationId;
      invitationTokenHash?: string;
      signup?: StaffSignupInput;
    }> = {},
    forceProviderAuthentication = false,
    respondWithNavigation = false,
  ): Promise<void> => {
    const now = clock();
    const authorization = await dependencies.oidcClient.begin(
      purpose === "login" && forceProviderAuthentication ? "reauthenticate" : purpose,
    );
    const transaction = dependencies.envelopeProtector.sealTransaction({
      ...binding,
      codeVerifier: authorization.codeVerifier,
      expiresAt: new Date(now.getTime() + BROWSER_AUTH_POLICY.loginTransactionLifetimeMilliseconds),
      issuedAt: now,
      maximumAgeSeconds:
        purpose === "step_up"
          ? BROWSER_AUTH_POLICY.stepUpMaximumAgeSeconds
          : BROWSER_AUTH_POLICY.normalLoginMaximumAgeSeconds,
      nonce: authorization.nonce,
      purpose,
      returnPath,
      state: authorization.state,
    });
    setTransactionCookie(reply, transaction);
    if (respondWithNavigation) {
      const navigation = { authorization_url: authorization.authorizationUrl };
      if (!isSchemaValue(StaffStepUpNavigationSchema, navigation))
        throw new TypeError("Invalid staff authorization navigation");
      await reply.header("cache-control", "no-store").send(navigation);
    } else await reply.redirect(authorization.authorizationUrl, 302);
  };

  api.get(STAFF_AUTH_PREFIX + "/login", async (request, reply) => {
    rejectDuplicateSecurityCookies(request);
    const query = request.query as Readonly<Record<string, unknown>>;
    await begin(
      "login",
      resolveSafeReturnPath(query["return_to"], "/"),
      reply,
      {},
      query["reauthenticate"] === "true",
    );
  });

  const signup = dependencies.signup;
  const issueStaffSession = async (
    request: FastifyRequest,
    reply: FastifyReply,
    evidence: SessionAuthenticationEvidence,
    now: Date,
  ): Promise<void> => {
    const previous = request.cookies[BROWSER_AUTH_COOKIE_NAMES.session];
    if (previous !== undefined) {
      try {
        const credential = dependencies.envelopeProtector.openSession(previous, now);
        await dependencies.sessions.revokeSession(credential.sessionToken);
      } catch (error) {
        if (!(error instanceof BrowserAuthenticationTokenInvalidError)) throw error;
      }
    }
    const issued = await dependencies.sessions.createSession(evidence);
    setApplicationCookies(reply, dependencies.envelopeProtector, issued, now);
  };

  const clerk = dependencies.clerk;
  const clerkOwnerLink = dependencies.clerkOwnerLink;
  if (clerk !== undefined && dependencies.clerkStepUpEnabled === true) {
    api.post(STAFF_AUTH_PREFIX + "/clerk/step-up", { bodyLimit: 256 }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { session, credential } = await requireMutationSession(request, reply, false);
      const organizationId = request.headers["x-organization-context"];
      if (!isSchemaValue(OrganizationIdSchema, organizationId))
        throw new AuthorizationDeniedError();
      await resolveAuthorizationContext(
        session,
        organizationId,
        dependencies.authorizationResolver,
      );

      const proof = await verifyClerkRequest(request, clerk);
      if (proof.verifiedEmailTarget === null) throw new OidcCredentialInvalidError();
      const authentication = await authenticateValidatedExternalIdentity(
        proof.identity,
        dependencies.identityResolver,
      );
      if (authentication.userId !== session.userId) throw new AuthorizationDeniedError();

      const now = clock();
      const evidence = createSessionAuthenticationEvidence(authentication, proof);
      if (!isFreshStepUp(evidence, now)) {
        // Clerk's useReverification response format. Its retry must pass the same server checks.
        await reply.code(403).send({
          clerk_error: {
            type: "forbidden",
            reason: "reverification-error",
            metadata: { reverification: "strict_mfa" },
          },
        });
        return;
      }
      const rotated = await dependencies.sessions.rotateSession(credential.sessionToken, evidence);
      setApplicationCookies(reply, dependencies.envelopeProtector, rotated, now);
      await reply.code(204).send();
    });
  }
  if (
    clerk !== undefined &&
    dependencies.clerkPreviewOnly === true &&
    clerkOwnerLink !== undefined
  ) {
    api.post(STAFF_AUTH_PREFIX + "/clerk/link", { bodyLimit: 256 }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { session } = await requireMutationSession(request, reply, false);
      const now = clock();
      if (!isFreshStepUp(session, now)) throw new StaffOperationError("step_up_required");
      const owner = await resolveAuthorizationContext(
        session,
        clerkOwnerLink.organizationId,
        dependencies.authorizationResolver,
      );
      if (owner.role !== "owner") throw new AuthorizationDeniedError();
      const proof = await verifyClerkRequest(request, clerk);
      const clerkAge = now.getTime() - proof.authenticationTime.getTime();
      if (
        proof.verifiedEmailTarget === null ||
        !Number.isFinite(clerkAge) ||
        clerkAge < 0 ||
        clerkAge >= SESSION_POLICY.stepUpFreshnessMilliseconds
      ) {
        throw new OidcCredentialInvalidError();
      }
      await clerkOwnerLink.link(owner, proof.identity, createAuditContext(request, now));
      await reply.code(204).send();
    });
  }
  if (clerk !== undefined && signup !== undefined) {
    const openClerkSignup = dependencies.clerkPreviewOnly !== true;
    const previewSignupSubject = dependencies.clerkPreviewSignupSubject;
    api.post(STAFF_AUTH_PREFIX + "/clerk/session", { bodyLimit: 4096 }, async (request, reply) => {
      rejectDuplicateSecurityCookies(request);
      requireMutationBrowserProof(request, dependencies.config);
      reply.header("cache-control", "no-store");
      if (!isSchemaValue(StaffClerkSessionInputSchema, request.body))
        throw new StaffSignupValidationError();
      if (
        !openClerkSignup &&
        previewSignupSubject === undefined &&
        request.body.signup !== undefined
      )
        throw new OidcCredentialInvalidError();
      const proof = await verifyClerkRequest(request, clerk);
      const now = clock();
      const age = now.getTime() - proof.authenticationTime.getTime();
      if (
        proof.verifiedEmailTarget === null ||
        age < 0 ||
        age >= BROWSER_AUTH_POLICY.normalLoginMaximumAgeSeconds * 1_000 ||
        (requiresStaffBrowserMfa(dependencies.config, "login") &&
          proof.authenticationLevel !== "mfa")
      )
        throw new OidcCredentialInvalidError();

      const allowClerkSignup = openClerkSignup || proof.identity.subject === previewSignupSubject;
      let workspacePath = resolveSafeReturnPath(request.body.return_to, "/staff");
      if (request.body.signup !== undefined) {
        if (!allowClerkSignup) throw new OidcCredentialInvalidError();
        const workspaceId = await signup.registerFirstOwner({
          audit: createAuditContext(request, now),
          details: request.body.signup,
          identity: proof.identity,
        });
        workspacePath = "/staff?organization=" + workspaceId;
      }

      let authentication: Awaited<ReturnType<typeof authenticateValidatedExternalIdentity>>;
      try {
        authentication = await authenticateValidatedExternalIdentity(
          proof.identity,
          dependencies.identityResolver,
        );
      } catch (error) {
        if (
          allowClerkSignup &&
          error instanceof ExternalIdentityUnmappedError &&
          request.body.signup === undefined
        ) {
          await reply.code(409).send({ code: "clinic_setup_required" });
          return;
        }
        throw error;
      }
      if (
        request.body.signup === undefined &&
        (workspacePath === "/" || workspacePath === "/staff")
      ) {
        const workspaceId = await signup.resolveFirstOwnerWorkspace(proof.identity);
        if (workspaceId !== null) workspacePath = "/staff?organization=" + workspaceId;
      }
      const navigation = { workspace_path: workspacePath };
      if (!isSchemaValue(StaffClerkSessionNavigationSchema, navigation))
        throw new TypeError("Invalid Clerk workspace navigation");
      await issueStaffSession(
        request,
        reply,
        createSessionAuthenticationEvidence(authentication, proof),
        now,
      );
      await reply.send(navigation);
    });
  }

  if (signup !== undefined) {
    api.post(STAFF_AUTH_PREFIX + "/signup", { bodyLimit: 4096 }, async (request, reply) => {
      rejectDuplicateSecurityCookies(request);
      requireMutationBrowserProof(request, dependencies.config);
      if (!isSchemaValue(StaffSignupInputSchema, request.body)) {
        throw new StaffSignupValidationError();
      }
      await begin("signup", "/signup", reply, { signup: request.body }, false, true);
    });
  }

  api.post(STAFF_AUTH_PREFIX + "/invitation", async (request, reply) => {
    rejectDuplicateSecurityCookies(request);
    requireMutationBrowserProof(request, dependencies.config);
    const body = requireObjectBody(request.body);
    const token = requireInvitationToken(body["invitation_token"]);
    const organizationId = body["organization_id"];
    if (!isSchemaValue(OrganizationIdSchema, organizationId)) {
      throw new InvitationTokenInvalidError();
    }
    await begin("invitation", resolveSafeReturnPath(body["return_to"], "/"), reply, {
      invitationOrganizationId: organizationId,
      invitationTokenHash: invitationTokenDigest(token),
    });
  });

  api.post(STAFF_AUTH_PREFIX + "/step-up", async (request, reply) => {
    const resolved = await requireMutationSession(request, reply);
    const body = requireObjectBody(request.body);
    await begin(
      "step_up",
      resolveSafeReturnPath(body["return_to"], "/"),
      reply,
      {
        expectedSessionId: resolved.session.sessionId,
        expectedUserId: resolved.session.userId,
      },
      false,
      request.headers.accept === "application/json",
    );
  });

  api.get(STAFF_AUTH_PREFIX + "/callback", async (request, reply) => {
    let stage: AuthCallbackStage = "transaction_cookie_missing";
    let returnPath = "/staff";
    let isSignup = false;
    try {
      rejectDuplicateSecurityCookies(request);
      const now = clock();
      const sealed = request.cookies[BROWSER_AUTH_COOKIE_NAMES.loginTransaction];
      reply.clearCookie(BROWSER_AUTH_COOKIE_NAMES.loginTransaction, baseCookie);
      if (sealed === undefined) throw new BrowserAuthenticationTokenInvalidError();

      stage = "transaction_envelope_invalid_or_expired";
      const transaction = dependencies.envelopeProtector.openTransaction(sealed, now);
      returnPath = transaction.returnPath;
      isSignup = transaction.purpose === "signup";
      const query = request.query as Readonly<Record<string, unknown>>;
      if (typeof query["error"] === "string") {
        stage = "provider_authorization_error";
        throw new OidcCredentialInvalidError();
      }
      if (query["state"] !== transaction.state) {
        stage = "state_mismatch";
        throw new BrowserAuthenticationTokenInvalidError();
      }
      if (typeof query["code"] !== "string" || query["code"].length < 1) {
        stage = "authorization_code_missing";
        throw new BrowserAuthenticationTokenInvalidError();
      }

      stage = "state_replay";
      consumeState(transaction.state, now);
      const callback = new URL(dependencies.config.callbackUri);
      callback.search = new URL(request.url, dependencies.config.callbackUri).search;

      stage = "token_exchange_or_oidc_response_validation";
      const oidc = await dependencies.oidcClient.complete({
        callbackUrl: callback,
        codeVerifier: transaction.codeVerifier,
        expectedNonce: transaction.nonce,
        expectedState: transaction.state,
        maximumAgeSeconds: transaction.maximumAgeSeconds,
      });
      if (
        requiresStaffBrowserMfa(dependencies.config, transaction.purpose) &&
        oidc.authenticationLevel !== "mfa"
      ) {
        stage = "mfa_required";
        throw new OidcCredentialInvalidError();
      }

      stage = "id_token_validation";
      const verifiedIdentity = await dependencies.oidcVerifier.verify({
        expectedNonce: transaction.nonce,
        idToken: oidc.idToken,
      });

      if (
        (transaction.purpose === "signup" ||
          (transaction.purpose === "login" &&
            dependencies.config.stagingSimpleSignIn &&
            oidc.authenticationLevel === "single_factor")) &&
        oidc.verifiedEmailTarget === null
      ) {
        await reply.redirect("/signup?result=verify-email", 303);
        return;
      }

      if (transaction.purpose === "invitation") {
        stage = "invitation_proof_issuance";
        if (
          oidc.verifiedEmailTarget === null ||
          transaction.invitationOrganizationId === undefined ||
          transaction.invitationTokenHash === undefined
        ) {
          throw new InvitationTokenInvalidError();
        }
        const proof = dependencies.envelopeProtector.sealInvitationProof({
          authenticationLevel: oidc.authenticationLevel,
          authenticationTime: oidc.authenticationTime,
          expiresAt: new Date(
            now.getTime() + BROWSER_AUTH_POLICY.invitationProofLifetimeMilliseconds,
          ),
          identity: verifiedIdentity,
          invitationOrganizationId: transaction.invitationOrganizationId,
          invitationTokenHash: transaction.invitationTokenHash,
          issuedAt: now,
          verifiedEmailTarget: canonicalizeInvitationEmailTarget(oidc.verifiedEmailTarget),
        });
        setInvitationProofCookie(reply, proof);
        await reply.redirect(transaction.returnPath, 303);
        return;
      }

      if (transaction.purpose === "signup") {
        stage = "signup_provisioning";
        if (signup === undefined || transaction.signup === undefined) {
          throw new AuthorizationDeniedError();
        }
        const organizationId = await signup.registerFirstOwner({
          audit: createAuditContext(request, now),
          details: transaction.signup,
          identity: verifiedIdentity,
        });
        returnPath = "/staff?organization=" + organizationId;
      }

      stage = "external_identity_resolution";
      const authentication = await authenticateValidatedExternalIdentity(
        verifiedIdentity,
        dependencies.identityResolver,
      );
      if (transaction.purpose === "login" && (returnPath === "/" || returnPath === "/staff")) {
        const organizationId = await signup?.resolveFirstOwnerWorkspace(verifiedIdentity);
        if (organizationId !== null && organizationId !== undefined) {
          returnPath = "/staff?organization=" + organizationId;
        }
      }
      const evidence = createSessionAuthenticationEvidence(authentication, oidc);

      stage = "session_issuance";
      if (transaction.purpose === "step_up") {
        const current = await resolveSession(request, reply, false);
        if (
          current.session.sessionId !== transaction.expectedSessionId ||
          current.session.userId !== transaction.expectedUserId ||
          authentication.userId !== transaction.expectedUserId ||
          !isFreshStepUp(evidence, now)
        ) {
          throw new AuthorizationDeniedError();
        }
        const rotated = await dependencies.sessions.rotateSession(
          current.credential.sessionToken,
          evidence,
        );
        setApplicationCookies(reply, dependencies.envelopeProtector, rotated, now);
      } else {
        await issueStaffSession(request, reply, evidence, now);
      }
      await reply.redirect(returnPath, 303);
    } catch (error) {
      request.log.warn(
        {
          authCallbackFailure: authCallbackFailureCode(stage, error),
          requestId: request.id,
        },
        "staff authentication callback rejected",
      );
      if (isSignup) {
        await reply.redirect(
          error instanceof ExternalIdentityDeniedError
            ? "/signup?result=account-unavailable"
            : "/signup?result=retry",
          303,
        );
        return;
      }
      const recovery = authCallbackRecovery(error);
      if (recovery !== null) {
        clearSecurityCookies(reply);
        const pilotOrganization =
          clerk !== undefined && dependencies.clerkPreviewOnly === true
            ? clerkOwnerLink?.organizationId
            : undefined;
        await reply.redirect(staffAuthRecoveryPath(returnPath, recovery, pilotOrganization), 303);
        return;
      }
      throw error;
    }
  });

  api.get(STAFF_AUTH_PREFIX + "/session", async (request, reply) => {
    // Probe context never bypasses the normal envelope/origin validation above.
    // Other protected routes never receive this request-local resolver.
    const probe = dependencies.sessionConnectionProbe;
    // Browsers normally omit Origin on same-origin GET. In that case require
    // the complete fetch shape; never derive an origin from Host or Referer.
    const browserGet =
      request.headers.origin === undefined &&
      ["cors", "same-origin"].includes(String(request.headers["sec-fetch-mode"])) &&
      request.headers["sec-fetch-dest"] === "empty";
    const sameOrigin =
      request.headers["sec-fetch-site"] === "same-origin" &&
      (request.headers.origin === dependencies.config.staffApplicationOrigin || browserGet);
    const { session } = await resolveSession(
      request,
      reply,
      true,
      probe === undefined || !sameOrigin
        ? undefined
        : (token) =>
            probe.resolveSession(
              request.headers[S22_CONNECTION_FAULT_HEADER],
              token,
              (normalToken) => dependencies.sessions.resolveSession(normalToken),
              (metadata) => {
                reply.header(S22_CONNECTION_FAULT_HEADER, JSON.stringify(metadata));
              },
            ),
    );
    return {
      absolute_expires_at: session.absoluteExpiresAt.toISOString(),
      assurance: session.authenticationLevel,
      assurance_fresh: isFreshStepUp(session, clock()),
      authenticated: true,
      idle_expires_at: session.idleExpiresAt.toISOString(),
      session_id: session.sessionId,
      user_id: session.userId,
    };
  });

  api.get(
    "/v1/staff/me",
    { schema: { response: { 200: StaffMeResponseSchema } } },
    async (request, reply) => {
      const { session } = await resolveSession(request, reply);
      const organizationId = request.headers["x-organization-context"];
      if (!isSchemaValue(OrganizationIdSchema, organizationId)) {
        throw new AuthorizationDeniedError();
      }
      const context = await resolveAuthorizationContext(
        session,
        organizationId,
        dependencies.authorizationResolver,
      );
      const candidateRequestId = `request:${request.id}`;
      if (!isSchemaValue(RequestIdSchema, candidateRequestId)) {
        throw new TypeError("Fastify request identifier is invalid");
      }
      reply.header("cache-control", "no-store");
      return {
        data: {
          active_organization: {
            allowed_location_ids: context.allowedLocationIds,
            location_scope: context.locationScope,
            membership_id: context.membershipId,
            organization_id: context.organizationId,
            role: context.role,
            sensitive_fields_visible: hasPermission(context.role, "contacts.read_sensitive"),
          },
          user_id: context.userId,
        },
        meta: { request_id: candidateRequestId },
      };
    },
  );

  api.post(STAFF_AUTH_PREFIX + "/logout", async (request, reply) => {
    const { credential } = await requireMutationSession(request, reply, false);
    try {
      await dependencies.sessions.revokeSession(credential.sessionToken);
      clearSecurityCookies(reply);
      await reply.code(204).send();
    } catch (error) {
      clearSecurityCookies(reply);
      throw error;
    }
  });

  api.post(STAFF_AUTH_PREFIX + "/organization", async (request, reply) => {
    const resolved = await requireMutationSession(request, reply, false);
    const body = requireObjectBody(request.body);
    const organizationId = body["organization_id"];
    if (!isSchemaValue(OrganizationIdSchema, organizationId)) {
      throw new AuthorizationDeniedError();
    }
    const context = await resolveAuthorizationContext(
      resolved.session,
      organizationId,
      dependencies.authorizationResolver,
    );
    const issued = await dependencies.sessions.rotateSession(resolved.credential.sessionToken);
    setApplicationCookies(reply, dependencies.envelopeProtector, issued, clock());
    return {
      location_scope: context.locationScope,
      organization_id: context.organizationId,
      role: context.role,
    };
  });

  api.post(STAFF_AUTH_PREFIX + "/invitation/accept", async (request, reply) => {
    rejectDuplicateSecurityCookies(request);
    requireMutationBrowserProof(request, dependencies.config);
    const now = clock();
    const body = requireObjectBody(request.body);
    const token = requireInvitationToken(body["invitation_token"]);
    const sealedProof = request.cookies[BROWSER_AUTH_COOKIE_NAMES.invitationProof];
    reply.clearCookie(BROWSER_AUTH_COOKIE_NAMES.invitationProof, baseCookie);
    if (sealedProof === undefined) throw new InvitationTokenInvalidError();
    const proof = dependencies.envelopeProtector.openInvitationProof(sealedProof, now);
    if (!equalDigest(invitationTokenDigest(token), proof.invitationTokenHash)) {
      throw new InvitationTokenInvalidError();
    }
    if (dependencies.config.requireMfa && proof.authenticationLevel !== "mfa") {
      throw new InvitationTokenInvalidError();
    }
    let accepted: InvitationAcceptanceResult;
    try {
      accepted = await dependencies.invitationAcceptance.accept({
        audit: createAuditContext(request, now),
        identity: proof.identity,
        organizationId: proof.invitationOrganizationId,
        token,
        verifiedEmailTarget: proof.verifiedEmailTarget,
      });
    } catch (error) {
      if (
        error instanceof InvitationTokenInvalidError ||
        error instanceof MembershipLifecycleConflictError ||
        error instanceof MembershipLifecycleNotFoundError ||
        error instanceof MembershipLifecyclePermissionDeniedError
      ) {
        throw new InvitationTokenInvalidError();
      }
      throw error;
    }
    const authentication = await authenticateValidatedExternalIdentity(
      proof.identity,
      dependencies.identityResolver,
    );
    if (authentication.userId !== accepted.userId) throw new InvitationTokenInvalidError();
    const evidence = createSessionAuthenticationEvidence(authentication, proof);
    const issued = await dependencies.sessions.createSession(evidence);
    setApplicationCookies(reply, dependencies.envelopeProtector, issued, now);
    return { membership_id: accepted.membershipId, outcome: accepted.outcome };
  });

  if (staffConfiguration !== undefined) {
    registerStaffConfiguration(api, staffConfiguration, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveMutationSession: async (request, reply) =>
        (await requireMutationSession(request, reply)).session,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffConversations !== undefined) {
    registerStaffConversationQueries(api, staffConversations, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffOperations !== undefined) {
    registerStaffOperations(api, staffOperations, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveMutationSession: async (request, reply) =>
        (await requireMutationSession(request, reply)).session,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffAnalytics !== undefined) {
    registerStaffAnalytics(api, staffAnalytics, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffTelegram !== undefined) {
    registerStaffTelegramManagement(api, staffTelegram, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveMutationSession: async (request, reply) =>
        (await requireMutationSession(request, reply)).session,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffInstagram !== undefined) {
    registerStaffInstagramManagement(api, staffInstagram, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveMutationSession: async (request, reply) =>
        (await requireMutationSession(request, reply)).session,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffWidgetManagement !== undefined) {
    registerStaffWidgetManagement(api, staffWidgetManagement, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveMutationSession: async (request, reply) =>
        (await requireMutationSession(request, reply)).session,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
  if (staffS22WidgetCohort !== undefined) {
    registerStaffS22WidgetCohort(api, staffS22WidgetCohort, {
      authorizationResolver: dependencies.authorizationResolver,
      resolveMutationSession: async (request, reply) =>
        (await requireMutationSession(request, reply)).session,
      resolveReadSession: async (request, reply) => (await resolveSession(request, reply)).session,
    });
  }
};

export const createApi = (options: ApiOptions = {}): FastifyInstance => {
  if (options.staffOperations !== undefined && options.staffAuth === undefined)
    throw new TypeError("Private staff operations require staff authentication");
  if (options.staffAnalytics !== undefined && options.staffAuth === undefined)
    throw new TypeError("Private staff analytics require staff authentication");
  if (options.staffConfiguration !== undefined && options.staffAuth === undefined) {
    throw new TypeError("Staff configuration routes require the staff authentication boundary");
  }
  if (options.staffConversations !== undefined && options.staffAuth === undefined) {
    throw new TypeError("Staff conversation routes require the staff authentication boundary");
  }
  if (options.staffTelegram !== undefined && options.staffAuth === undefined) {
    throw new TypeError("Staff Telegram routes require the staff authentication boundary");
  }
  if (options.staffInstagram !== undefined && options.staffAuth === undefined)
    throw new TypeError("Staff Instagram routes require the staff authentication boundary");
  if (options.staffWidgetManagement !== undefined && options.staffAuth === undefined)
    throw new TypeError("Staff Widget routes require the staff authentication boundary");
  if (options.staffS22WidgetCohort !== undefined && options.staffAuth === undefined)
    throw new TypeError("S22 Widget cohort routes require the staff authentication boundary");
  const api = Fastify({
    ajv: { customOptions: { removeAdditional: false, strict: false } },
    logController: new LogController({ disableRequestLogging: true }),
    logger: options.logger ?? false,
  });
  if (options.logger !== undefined && options.logger !== false) {
    api.addHook("onRequest", (request, _reply, done) => {
      request.log.info(
        { method: request.method, path: request.url.split("?", 1)[0], requestId: request.id },
        "request received",
      );
      done();
    });
  }
  api.get("/health", () => ({ service: "api", status: "ok" }));
  const widget = options.widget;
  if (widget !== undefined) {
    void api.register((widgetApi) => {
      widgetApi.setErrorHandler((error, request, reply) => {
        const problem = safeProblem(request, error);
        if (error instanceof WidgetRateLimitError) {
          widget.metrics?.observe({
            channel: "widget",
            kind: "rate_limit_rejection",
            outcome: "denied",
          });
        } else if (error instanceof WidgetOriginInvalidError) {
          widget.metrics?.observe({
            channel: "widget",
            kind: "origin_denial",
            outcome: "denied",
          });
        } else if (error instanceof WidgetTokenInvalidError) {
          widget.metrics?.observe({
            channel: "widget",
            kind: "authentication_denial",
            outcome: "denied",
          });
        }
        reply.header("cache-control", "no-store");
        reply.header("referrer-policy", "no-referrer");
        reply.header("vary", "Origin");
        if (error instanceof WidgetRateLimitError) {
          reply.header("retry-after", String(error.retryAfterSeconds));
        }
        void reply.type("application/problem+json").code(problem.status).send(problem.body);
      });
      registerWidgetRoutes(widgetApi, widget);
    });
  }
  const telegramWebhook = options.telegramWebhook;
  if (telegramWebhook !== undefined) {
    void api.register((telegramApi) => {
      telegramApi.setErrorHandler((error, request, reply) => {
        const telegramProblem = telegramHttpProblem(error);
        const statusCode: unknown =
          error instanceof Error ? Reflect.get(error, "statusCode") : null;
        const status =
          telegramProblem?.status ??
          (statusCode === 413 ? 413 : statusCode === 400 || statusCode === 415 ? 400 : 503);
        const code =
          telegramProblem?.code ??
          (status === 413
            ? "payload_too_large"
            : status === 400
              ? "validation_failed"
              : "dependency_unavailable");
        void reply
          .type("application/problem+json")
          .code(status)
          .send({
            code,
            request_id: request.id,
            status,
            title: status >= 500 ? "Service unavailable" : "Request denied",
            type: "https://lead-agent.invalid/problems/" + code,
          });
      });
      registerTelegramWebhook(telegramApi, telegramWebhook);
    });
  }
  const staffAuth = options.staffAuth;
  const instagramWebhook = options.instagramWebhook;
  if (instagramWebhook !== undefined) {
    void api.register((instagramApi) => {
      instagramApi.setErrorHandler((error, request, reply) => {
        const problem = instagramHttpProblem(error);
        const statusCode: unknown =
          error instanceof Error ? Reflect.get(error, "statusCode") : null;
        const status =
          problem?.status ??
          (statusCode === 413 ? 413 : statusCode === 400 || statusCode === 415 ? 400 : 503);
        const code =
          problem?.code ??
          (status === 413
            ? "payload_too_large"
            : status === 400
              ? "validation_failed"
              : "dependency_unavailable");
        request.log.warn({ code, requestId: request.id }, "Instagram request rejected");
        void reply
          .header("cache-control", "no-store")
          .header("referrer-policy", "no-referrer")
          .type("application/problem+json")
          .code(status)
          .send({
            code,
            request_id: request.id,
            status,
            title: "Request unavailable",
            type: "https://lead-agent.invalid/problems/" + code,
          });
      });
      registerInstagramPublicRoutes(instagramApi, instagramWebhook);
    });
  }
  if (staffAuth !== undefined) {
    void api.register((staffApi) =>
      registerStaffAuth(
        staffApi,
        staffAuth,
        options.staffConfiguration,
        options.staffConversations,
        options.staffTelegram,
        options.staffInstagram,
        options.staffOperations,
        options.staffAnalytics,
        options.staffWidgetManagement,
        options.staffS22WidgetCohort,
      ),
    );
  }
  return api;
};

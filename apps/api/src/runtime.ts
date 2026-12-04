import {
  createAuth0OidcVerifierConfig,
  createIdentityDatabaseRuntimeConfig,
  createTenantDatabaseRuntimeConfig,
  loadCustomerDataProtectionConfig,
  loadStaffWebAuthConfig,
  loadTelegramPlatformConfig,
  loadInstagramPlatformConfig,
  loadWidgetSecurityConfig,
  loadWidgetEmbedConfig,
  loadS22ConnectionFaultProfile,
} from "@lead-agent/config";
import { OrganizationIdSchema, isSchemaValue } from "@lead-agent/contracts";
import {
  createAuthorizationDatabaseRuntime,
  createIdentityDatabaseRuntime,
  createInboundRouteDatabaseRuntime,
  createMembershipLifecycleDatabaseRuntime,
  createSessionDatabaseRuntime,
  createTenantDatabaseRuntime,
} from "@lead-agent/database";
import {
  createAuth0BrowserOidcClient,
  createAuth0OidcIdentityVerifier,
  createClerkStaffSessionVerifier,
} from "@lead-agent/integrations";
import {
  createApplicationSessionLifecycle,
  createBrowserAuthEnvelopeProtector,
  createCustomerDataProtection,
  createInvitationEmailTargetProtector,
  createMembershipLifecycle,
} from "@lead-agent/security";
import type { FastifyInstance } from "fastify";

import { createApi, STAFF_AUTH_LOG_REDACTION_PATHS } from "./auth/plugin.js";
import { WIDGET_LOG_REDACTION_PATHS } from "./widget/plugin.js";
import { createStaffConfigurationDependencies } from "./configuration/composition.js";
import { createStaffOperationsDependencies } from "./staff/composition.js";
import { createS9ConversationComposition } from "./conversations/composition.js";
import {
  createStaffWidgetManagementDependencies,
  createWidgetDependencies,
} from "./widget/composition.js";
import { createStaffS22WidgetCohortDependencies } from "./staff/s22-widget-cohort-composition.js";
import { createTelegramApiComposition } from "./telegram/composition.js";
import { createInstagramApiComposition } from "./instagram/composition.js";
import type { CredentialSecretStore } from "@lead-agent/application";
import { createOperationalMetrics } from "@lead-agent/observability";
import { createStaffAnalyticsDependencies } from "./analytics/composition.js";
import { createS22SessionProbe } from "./diagnostics/s22-connection-fault.js";

const requireEnvironment = (environment: NodeJS.ProcessEnv, name: string): string => {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw new TypeError(name + " is required");
  return value;
};

const observeDatabaseFailure = (error: Error): void => {
  void error;
  console.error("Authentication database pool reported an unexpected failure");
};

export const createApiFromEnvironment = (
  environment: NodeJS.ProcessEnv,
  options: Readonly<{ credentialSecretStore?: CredentialSecretStore }> = {},
): FastifyInstance => {
  const instagramConfig =
    environment["INSTAGRAM_APP_ID"] === undefined ? null : loadInstagramPlatformConfig(environment);
  const credentials = options.credentialSecretStore;
  if (instagramConfig !== null && credentials === undefined)
    throw new TypeError("Instagram requires a configured writable managed credential secret store");
  const web = loadStaffWebAuthConfig(environment);
  const authenticationDatabase = createIdentityDatabaseRuntimeConfig({
    connectionString: requireEnvironment(environment, "AUTH_DATABASE_URL"),
  });
  const tenantDatabase = createTenantDatabaseRuntimeConfig({
    connectionString: requireEnvironment(environment, "DATABASE_URL"),
  });
  const ingressDatabase = createTenantDatabaseRuntimeConfig({
    connectionString: requireEnvironment(environment, "INGRESS_DATABASE_URL"),
  });
  const identityRuntime = createIdentityDatabaseRuntime(authenticationDatabase, {
    onUnexpectedPoolError: observeDatabaseFailure,
  });
  const sessionRuntime = createSessionDatabaseRuntime(authenticationDatabase, {
    onUnexpectedPoolError: observeDatabaseFailure,
  });
  const authorizationRuntime = createAuthorizationDatabaseRuntime(authenticationDatabase, {
    onUnexpectedPoolError: observeDatabaseFailure,
  });
  const tenantRuntime = createTenantDatabaseRuntime(tenantDatabase, {
    onUnexpectedPoolError: observeDatabaseFailure,
  });
  const ingressRuntime = createInboundRouteDatabaseRuntime(ingressDatabase, {
    onUnexpectedPoolError: observeDatabaseFailure,
  });
  const metrics = createOperationalMetrics();
  const customerDataConfig = loadCustomerDataProtectionConfig(environment);
  const telegram = createTelegramApiComposition(
    tenantRuntime,
    ingressRuntime,
    customerDataConfig,
    loadTelegramPlatformConfig(environment),
  );
  const conversations = createS9ConversationComposition(
    tenantRuntime,
    customerDataConfig,
    web.browserEnvelopeKey,
  );
  const instagram =
    instagramConfig !== null && credentials !== undefined
      ? createInstagramApiComposition(
          tenantRuntime,
          ingressRuntime,
          customerDataConfig,
          instagramConfig,
          credentials,
        )
      : null;
  const membershipRuntime = createMembershipLifecycleDatabaseRuntime(
    authenticationDatabase,
    tenantRuntime,
    { onUnexpectedPoolError: observeDatabaseFailure },
  );
  const targetProtector = createInvitationEmailTargetProtector({
    encryptionKey: web.invitationTargetEncryptionKey,
    lookupKey: web.invitationTargetLookupKey,
  });
  const oidcVerifier = createAuth0OidcIdentityVerifier(
    createAuth0OidcVerifierConfig({ audience: web.clientId, issuer: web.issuer }),
  );
  const clerk =
    environment["CLERK_ISSUER"] === undefined && environment["CLERK_SECRET_KEY"] === undefined
      ? undefined
      : createClerkStaffSessionVerifier({
          issuer: requireEnvironment(environment, "CLERK_ISSUER"),
          apiKey: requireEnvironment(environment, "CLERK_SECRET_KEY"),
          staffOrigin: web.staffApplicationOrigin,
        });
  const clerkPreviewOnly = environment["CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"] === "true";
  const clerkSignupSubject = environment["CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT"];
  const stagingClerkDevelopment =
    environment["DEPLOYMENT_ENVIRONMENT"] === "staging" &&
    environment["CLERK_SECRET_KEY"]?.startsWith("sk_test_") === true &&
    /^https:\/\/[a-z0-9-]+\.clerk\.accounts\.dev$/u.test(environment["CLERK_ISSUER"] ?? "");
  const stagingClerkPreview = clerkPreviewOnly && stagingClerkDevelopment;
  const clerkPreviewSignupSubject =
    stagingClerkPreview &&
    clerkSignupSubject !== undefined &&
    /^user_[A-Za-z0-9]{1,128}$/u.test(clerkSignupSubject)
      ? clerkSignupSubject
      : undefined;
  const clerkLinkOrganization = environment["CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID"];
  const faultProfile = loadS22ConnectionFaultProfile(environment);
  const sessionConnectionProbe =
    faultProfile.state === "ready"
      ? createS22SessionProbe(
          faultProfile.profile,
          authenticationDatabase,
          environment,
          (receipt) => api.log.info(receipt, "Bounded staging connection probe"),
        )
      : undefined;
  const api = createApi({
    logger: {
      level: "info",
      redact: {
        censor: "[REDACTED]",
        paths: [...STAFF_AUTH_LOG_REDACTION_PATHS, ...WIDGET_LOG_REDACTION_PATHS],
      },
    },
    staffAuth: {
      authorizationResolver: authorizationRuntime,
      config: web,
      envelopeProtector: createBrowserAuthEnvelopeProtector(web.browserEnvelopeKey),
      identityResolver: identityRuntime,
      ...(stagingClerkPreview && isSchemaValue(OrganizationIdSchema, clerkLinkOrganization)
        ? {
            clerkOwnerLink: {
              organizationId: clerkLinkOrganization,
              link: ({ userId, organizationId, membershipId }, identity, audit) =>
                identityRuntime.linkFirstOwnerClerkIdentity({
                  userId,
                  organizationId,
                  membershipId,
                  priorIssuer: web.issuer,
                  identity,
                  audit,
                }),
            },
          }
        : {}),
      ...(clerk === undefined
        ? {}
        : {
            clerk,
            clerkStepUpEnabled: stagingClerkDevelopment,
            clerkPreviewOnly,
            ...(clerkPreviewSignupSubject === undefined ? {} : { clerkPreviewSignupSubject }),
          }),
      invitationAcceptance: {
        accept: async (input) => {
          const lifecycle = createMembershipLifecycle(membershipRuntime, targetProtector, {
            resolveVerifiedEmailTarget: (identity) =>
              Promise.resolve(
                identity.issuer === input.identity.issuer &&
                  identity.subject === input.identity.subject
                  ? input.verifiedEmailTarget
                  : null,
              ),
          });
          return lifecycle.acceptInvitation(input);
        },
      },
      oidcClient: createAuth0BrowserOidcClient(web),
      oidcVerifier,
      sessions: createApplicationSessionLifecycle(sessionRuntime),
      signup: identityRuntime,
      ...(sessionConnectionProbe === undefined ? {} : { sessionConnectionProbe }),
    },
    staffConfiguration: createStaffConfigurationDependencies(tenantRuntime, web.browserEnvelopeKey),
    staffOperations: createStaffOperationsDependencies(
      tenantRuntime,
      web.browserEnvelopeKey,
      createCustomerDataProtection(customerDataConfig),
    ),
    staffAnalytics: createStaffAnalyticsDependencies(tenantRuntime, metrics),
    staffWidgetManagement: createStaffWidgetManagementDependencies(tenantRuntime),
    ...(environment["DEPLOYMENT_ENVIRONMENT"] === "staging"
      ? { staffS22WidgetCohort: createStaffS22WidgetCohortDependencies(tenantRuntime) }
      : {}),
    staffConversations: conversations.staff,
    staffTelegram: telegram.staff,
    telegramWebhook: telegram.webhook,
    ...(instagram === null
      ? {}
      : { staffInstagram: instagram.staff, instagramWebhook: instagram.webhook }),
    widget: createWidgetDependencies(
      tenantRuntime,
      ingressRuntime,
      customerDataConfig,
      loadWidgetSecurityConfig(environment),
      loadWidgetEmbedConfig(environment),
      metrics,
    ),
  });
  if (faultProfile.state === "not_admitted") {
    api.log.warn(
      { operation: "s22_connection_fault", outcome: "not_admitted" },
      "Connection probe disabled",
    );
  }
  if (sessionConnectionProbe !== undefined) {
    api.addHook("onReady", () => sessionConnectionProbe.start());
  }
  api.addHook("onClose", async () => {
    await Promise.all([
      sessionConnectionProbe?.close(),
      membershipRuntime.close(),
      authorizationRuntime.close(),
      identityRuntime.close(),
      sessionRuntime.close(),
      tenantRuntime.close(),
      ingressRuntime.close(),
    ]);
  });
  return api;
};

import {
  MembershipIdSchema,
  OrganizationIdSchema,
  UserIdSchema,
  isSchemaValue,
  StaffStepUpNavigationSchema,
  type MembershipId,
  type OrganizationId,
  type StaffSignupInput,
  type UserId,
} from "@lead-agent/contracts";
import { createStaffWebAuthConfig } from "@lead-agent/config";
import {
  SESSION_POLICY,
  ExternalIdentityUnmappedError,
  SessionAuthenticationRequiredError,
  createBrowserAuthEnvelopeProtector,
  createOidcIdentityVerifier,
  restoreValidatedOidcIdentity,
  type ApplicationSessionLifecycle,
  type AuthenticatedApplicationSession,
  type InvitationAcceptanceResult,
} from "@lead-agent/security";
import { describe, expect, it } from "vitest";

import { createApi, type StaffAuthDependencies } from "../src/app.js";
import { authorizeOrganizationOperation } from "../src/auth/authorization.js";

const NOW = new Date("2026-09-12T08:00:00.000Z");
const CLERK_TEST_SUBJECT = "user_StagingFixture";
const USER_VALUE = "0193f1a8-7f65-7c28-a434-a10796c46701";
const OTHER_USER_VALUE = "0193f1a8-7f65-7c28-a434-a10796c46702";
const ORGANIZATION_A_VALUE = "0193f1a8-7f65-7c28-a434-a10796c46703";
const ORGANIZATION_B_VALUE = "0193f1a8-7f65-7c28-a434-a10796c46704";
const MEMBERSHIP_VALUE = "0193f1a8-7f65-7c28-a434-a10796c46705";
if (
  !isSchemaValue(UserIdSchema, USER_VALUE) ||
  !isSchemaValue(UserIdSchema, OTHER_USER_VALUE) ||
  !isSchemaValue(OrganizationIdSchema, ORGANIZATION_A_VALUE) ||
  !isSchemaValue(OrganizationIdSchema, ORGANIZATION_B_VALUE) ||
  !isSchemaValue(MembershipIdSchema, MEMBERSHIP_VALUE)
) {
  throw new TypeError("Invalid S6.6 API synthetic identifiers");
}
const USER_ID: UserId = USER_VALUE;
const OTHER_USER_ID: UserId = OTHER_USER_VALUE;
const ORGANIZATION_A: OrganizationId = ORGANIZATION_A_VALUE;
const ORGANIZATION_B: OrganizationId = ORGANIZATION_B_VALUE;
const MEMBERSHIP_ID: MembershipId = MEMBERSHIP_VALUE;
const SESSION_ID = "0193f1a8-7f65-7c28-a434-a10796c46706";
const ROTATED_SESSION_ID = "0193f1a8-7f65-7c28-a434-a10796c46707";
const NONCE = "n".repeat(43);
const VERIFIER = "v".repeat(43);
const SESSION_TOKEN = "t".repeat(43);
const ROTATED_TOKEN = "r".repeat(43);
const CSRF = "c".repeat(43);
const ROTATED_CSRF = "d".repeat(43);
const INVITATION_TOKEN = Buffer.alloc(32, 21).toString("base64url");
const STAFF_ORIGIN = "https://staff.example.test";
const SIGNUP_DETAILS = {
  display_name: "Synthetic Clinic",
  default_locale: "uz",
  default_time_zone: "Asia/Tashkent",
} as const;

const session = (
  overrides: Partial<AuthenticatedApplicationSession> = {},
): AuthenticatedApplicationSession =>
  Object.freeze({
    absoluteExpiresAt: new Date(NOW.getTime() + SESSION_POLICY.absoluteLifetimeMilliseconds),
    authenticationLevel: "mfa",
    authenticationTime: NOW,
    createdAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + SESSION_POLICY.idleTimeoutMilliseconds),
    lastSeenAt: NOW,
    rotatedAt: NOW,
    rotationDue: false,
    sessionId: SESSION_ID,
    userId: USER_ID,
    ...overrides,
  });

const setCookieLines = (headers: Readonly<Record<string, unknown>>): readonly string[] => {
  const value = headers["set-cookie"];
  if (typeof value === "string") return [value];
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
};

const cookieValue = (headers: Readonly<Record<string, unknown>>, name: string): string => {
  const prefix = name + "=";
  const line = setCookieLines(headers).find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) throw new TypeError("Expected cookie " + name);
  return line.slice(prefix.length).split(";", 1)[0]!;
};

const cookieHeader = (...values: readonly (readonly [string, string])[]): string =>
  values.map(([name, value]) => name + "=" + value).join("; ");

const authorizationState = (headers: Readonly<Record<string, unknown>>): string => {
  const location = headers["location"];
  if (typeof location !== "string") throw new TypeError("Expected authorization redirect");
  const state = new URL(location).searchParams.get("state");
  if (state === null) throw new TypeError("Expected OIDC state");
  return state;
};

type FixtureControls = {
  acceptedOrganizations: OrganizationId[];
  authorizationPurposes: string[];
  authenticationLevel: "mfa" | "single_factor";
  clerkAuthenticationTime: Date;
  clerkSubject: string;
  identityUser: UserId | null;
  membershipRole: "owner" | "admin" | "staff" | "analyst";
  membershipStatus: "active" | "suspended" | "revoked";
  revokedTokens: string[];
  rotationDue: boolean;
  rotationCount: number;
  signupDetails: StaffSignupInput[];
  verifiedEmail: string | null;
};

const createFixture = (stagingSimpleSignIn = false, clerkEnabled = false) => {
  const controls: FixtureControls = {
    acceptedOrganizations: [],
    authorizationPurposes: [],
    authenticationLevel: "mfa",
    clerkAuthenticationTime: NOW,
    clerkSubject: CLERK_TEST_SUBJECT,
    identityUser: USER_ID,
    membershipRole: "owner",
    membershipStatus: "active",
    revokedTokens: [],
    rotationDue: false,
    rotationCount: 0,
    signupDetails: [],
    verifiedEmail: "person@example.test",
  };
  let activeToken: string | null = null;
  let activeSession = session();
  let authorizationCount = 0;
  const sessions: ApplicationSessionLifecycle = {
    createSession: () => {
      activeToken = SESSION_TOKEN;
      activeSession = session();
      return Promise.resolve({
        csrfSecret: CSRF,
        evictedSessionCount: 0,
        session: activeSession,
        sessionToken: SESSION_TOKEN,
      });
    },
    resolveSession: (token) => {
      if (token !== activeToken) return Promise.reject(new SessionAuthenticationRequiredError());
      return Promise.resolve(session({ ...activeSession, rotationDue: controls.rotationDue }));
    },
    revokeSession: (token) => {
      controls.revokedTokens.push(token);
      if (token === activeToken) activeToken = null;
      return Promise.resolve();
    },
    revokeUserSessions: () => Promise.resolve(0),
    rotateSession: (token, evidence) => {
      if (token !== activeToken) return Promise.reject(new SessionAuthenticationRequiredError());
      controls.rotationCount += 1;
      activeToken = ROTATED_TOKEN;
      activeSession = session({
        authenticationLevel: evidence?.authenticationLevel ?? activeSession.authenticationLevel,
        authenticationTime: evidence?.authenticationTime ?? activeSession.authenticationTime,
        rotatedAt: NOW,
        sessionId: ROTATED_SESSION_ID,
      });
      return Promise.resolve({
        csrfSecret: ROTATED_CSRF,
        evictedSessionCount: 0,
        session: activeSession,
        sessionToken: ROTATED_TOKEN,
      });
    },
  };
  const configuration = createStaffWebAuthConfig({
    browserEnvelopeKey: Buffer.alloc(32, 1).toString("base64url"),
    callbackUri: "https://staff.example.test/v1/staff/auth/callback",
    clientId: "staff-client",
    clientSecret: "server-only-test-value",
    deploymentEnvironment: stagingSimpleSignIn ? "staging" : "production",
    environment: "production",
    invitationTargetEncryptionKey: Buffer.alloc(32, 2).toString("base64url"),
    invitationTargetLookupKey: Buffer.alloc(32, 3).toString("base64url"),
    issuer: "https://tenant.auth0.example/",
    requireMfa: true,
    stagingSimpleSignIn,
    staffAllowedOrigins: [STAFF_ORIGIN],
    staffApplicationOrigin: STAFF_ORIGIN,
  });
  const oidcVerifier = createOidcIdentityVerifier({
    verifyEvidence: () =>
      Promise.resolve({ issuer: configuration.issuer, subject: "auth0|verified-subject" }),
  });
  const dependencies: StaffAuthDependencies = {
    ...(clerkEnabled
      ? {
          clerk: {
            verify: () =>
              Promise.resolve({
                identity: restoreValidatedOidcIdentity({
                  issuer: "https://fixture.clerk.accounts.dev",
                  subject: controls.clerkSubject,
                }),
                verifiedEmailTarget: controls.verifiedEmail,
                authenticationLevel: controls.authenticationLevel,
                authenticationTime: controls.clerkAuthenticationTime,
              }),
          },
          clerkStepUpEnabled: stagingSimpleSignIn,
        }
      : {}),
    authorizationResolver: {
      resolveCurrentMembership: (userId, organizationId) =>
        organizationId === ORGANIZATION_A
          ? Promise.resolve({
              allowedLocationIds: [],
              locationScope: "all",
              membershipId: MEMBERSHIP_ID,
              organizationId,
              role: controls.membershipRole,
              status: controls.membershipStatus,
              userId,
            })
          : Promise.resolve(null),
    },
    clock: () => NOW,
    config: configuration,
    envelopeProtector: createBrowserAuthEnvelopeProtector(configuration.browserEnvelopeKey),
    identityResolver: {
      resolve: () =>
        controls.identityUser === null
          ? Promise.reject(new ExternalIdentityUnmappedError())
          : Promise.resolve(controls.identityUser),
    },
    invitationAcceptance: {
      accept: (input): Promise<InvitationAcceptanceResult> => {
        controls.acceptedOrganizations.push(input.organizationId);
        return Promise.resolve({
          externalIdentityCreated: true,
          membershipActivated: true,
          membershipId: MEMBERSHIP_ID,
          outcome: "activated",
          userCreated: true,
          userId: USER_ID,
        });
      },
    },
    oidcClient: {
      begin: (purpose) => {
        controls.authorizationPurposes.push(purpose);
        authorizationCount += 1;
        const state = String(authorizationCount).padStart(43, "s");
        return Promise.resolve({
          authorizationUrl:
            "https://tenant.auth0.example/authorize?client_id=staff-client&state=" + state,
          codeVerifier: VERIFIER,
          nonce: NONCE,
          state,
        });
      },
      complete: () =>
        Promise.resolve({
          authenticationLevel: controls.authenticationLevel,
          authenticationTime: NOW,
          idToken: "header.payload.signature",
          verifiedEmailTarget: controls.verifiedEmail,
        }),
    },
    oidcVerifier,
    sessions,
    signup: {
      registerFirstOwner: ({ details }) => {
        controls.signupDetails.push(details);
        controls.identityUser = USER_ID;
        return Promise.resolve(ORGANIZATION_A);
      },
      resolveFirstOwnerWorkspace: () =>
        Promise.resolve(controls.signupDetails.length === 0 ? null : ORGANIZATION_A),
    },
  };
  const api = createApi({ staffAuth: dependencies });
  return { api, controls, dependencies };
};

const startSignup = (fixture: ReturnType<typeof createFixture>) =>
  fixture.api.inject({
    method: "POST",
    url: "/v1/staff/auth/signup",
    headers: { origin: STAFF_ORIGIN, "sec-fetch-site": "same-origin" },
    payload: SIGNUP_DETAILS,
  });

const finishSignup = async (fixture: ReturnType<typeof createFixture>) => {
  const start = await startSignup(fixture);
  expect(start.statusCode).toBe(200);
  const { authorization_url: authorizationUrl } = start.json<{ authorization_url: string }>();
  const state = authorizationState({ location: authorizationUrl });
  return fixture.api.inject({
    method: "GET",
    url: "/v1/staff/auth/callback?code=signup-code&state=" + state,
    headers: {
      cookie: cookieHeader([
        "__Host-lead-auth-transaction",
        cookieValue(start.headers, "__Host-lead-auth-transaction"),
      ]),
    },
  });
};

describe("Clinic workspace signup", () => {
  it("requires both account proofs and the pilot's current owner membership before linking", async () => {
    const fixture = createFixture(true, true);
    const linked: Array<{ userId: UserId; organizationId: OrganizationId; subject: string }> = [];
    let stale = false;
    const api = createApi({
      staffAuth: {
        ...fixture.dependencies,
        sessions: {
          ...fixture.dependencies.sessions,
          resolveSession: async (token) => {
            const established = await fixture.dependencies.sessions.resolveSession(token);
            return stale ? { ...established, authenticationLevel: "single_factor" } : established;
          },
        },
        clerkPreviewOnly: true,
        clerkOwnerLink: {
          organizationId: ORGANIZATION_A,
          link: (owner, identity) => {
            linked.push({
              userId: owner.userId,
              organizationId: owner.organizationId,
              subject: identity.subject,
            });
            return Promise.resolve();
          },
        },
      },
    });
    try {
      const established = await establishSession(fixture);
      const attempt = (csrf = established.csrf) =>
        api.inject({
          method: "POST",
          url: "/v1/staff/auth/clerk/link",
          headers: {
            origin: STAFF_ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-csrf-token": csrf,
            cookie: cookieHeader(
              ["__Host-lead-session", established.session],
              ["__Host-lead-csrf", established.csrf],
            ),
            authorization: "Bearer clerk.session.fixture",
          },
        });

      expect((await attempt("x".repeat(43))).statusCode).toBe(403);
      stale = true;
      expect((await attempt()).statusCode).toBe(403);
      stale = false;
      fixture.controls.membershipRole = "admin";
      expect((await attempt()).statusCode).toBe(403);
      fixture.controls.membershipRole = "owner";
      fixture.controls.verifiedEmail = null;
      expect((await attempt()).statusCode).toBe(401);
      expect(linked).toEqual([]);

      fixture.controls.verifiedEmail = "verified@example.test";
      expect((await attempt()).statusCode).toBe(204);
      expect(linked).toEqual([
        {
          userId: USER_ID,
          organizationId: ORGANIZATION_A,
          subject: CLERK_TEST_SUBJECT,
        },
      ]);
    } finally {
      await api.close();
      await fixture.api.close();
    }
  });

  it("limits the Clerk staging preview to mapped staff and preserves their existing membership", async () => {
    const fixture = createFixture(true, true);
    const api = createApi({ staffAuth: { ...fixture.dependencies, clerkPreviewOnly: true } });
    fixture.controls.authenticationLevel = "single_factor";
    try {
      const request = {
        method: "POST" as const,
        url: "/v1/staff/auth/clerk/session",
        headers: {
          origin: STAFF_ORIGIN,
          "sec-fetch-site": "same-origin",
          authorization: "Bearer clerk.session.fixture",
        },
      };
      const signedIn = await api.inject({
        ...request,
        payload: { return_to: `/staff?organization=${ORGANIZATION_A}` },
      });
      expect(signedIn.statusCode).toBe(200);
      expect(signedIn.json()).toEqual({ workspace_path: `/staff?organization=${ORGANIZATION_A}` });
      const cookie = cookieHeader([
        "__Host-lead-session",
        cookieValue(signedIn.headers, "__Host-lead-session"),
      ]);
      const readMembership = (organizationId: OrganizationId) =>
        api.inject({
          url: "/v1/staff/me",
          headers: { "x-organization-context": organizationId, cookie },
        });
      const own = await readMembership(ORGANIZATION_A);
      expect(own.statusCode).toBe(200);
      expect(own.json()).toMatchObject({
        data: { user_id: USER_ID, active_organization: { membership_id: MEMBERSHIP_ID } },
      });
      expect((await readMembership(ORGANIZATION_B)).statusCode).toBe(403);

      fixture.controls.identityUser = null;
      const unmapped = await api.inject({ ...request, payload: {} });
      expect(unmapped.statusCode).toBe(401);
      const signup = await api.inject({ ...request, payload: { signup: SIGNUP_DETAILS } });
      expect(signup.statusCode).toBe(401);
      expect(fixture.controls.signupDetails).toEqual([]);
    } finally {
      await api.close();
      await fixture.api.close();
    }
  });

  it("exchanges a verified Clerk session for the same application owner session", async () => {
    const fixture = createFixture(true, true);
    fixture.controls.identityUser = null;
    fixture.controls.authenticationLevel = "single_factor";
    try {
      const request = {
        method: "POST" as const,
        url: "/v1/staff/auth/clerk/session",
        headers: {
          origin: STAFF_ORIGIN,
          "sec-fetch-site": "same-origin",
          authorization: "Bearer clerk.session.fixture",
        },
      };
      const setup = await fixture.api.inject({ ...request, payload: {} });
      expect(setup.statusCode).toBe(409);
      expect(setup.json()).toEqual({ code: "clinic_setup_required" });
      const signup = await fixture.api.inject({ ...request, payload: { signup: SIGNUP_DETAILS } });
      expect(signup.statusCode).toBe(200);
      expect(signup.json()).toEqual({ workspace_path: `/staff?organization=${ORGANIZATION_A}` });
      expect(cookieValue(signup.headers, "__Host-lead-session")).not.toBe("");
      const foreign = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/me",
        headers: {
          "x-organization-context": ORGANIZATION_B,
          cookie: cookieHeader([
            "__Host-lead-session",
            cookieValue(signup.headers, "__Host-lead-session"),
          ]),
        },
      });
      expect(foreign.statusCode).toBe(403);
      const signedIn = await fixture.api.inject({ ...request, payload: {} });
      expect(signedIn.statusCode).toBe(200);
      expect(signedIn.json()).toEqual(signup.json());
      expect(fixture.controls.signupDetails).toEqual([SIGNUP_DETAILS]);
    } finally {
      await fixture.api.close();
    }
  });

  it("allows only the configured Clerk preview subject to register a disposable workspace", async () => {
    const fixture = createFixture(true, true);
    const api = createApi({
      staffAuth: {
        ...fixture.dependencies,
        clerkPreviewOnly: true,
        clerkPreviewSignupSubject: CLERK_TEST_SUBJECT,
      },
    });
    fixture.controls.identityUser = null;
    fixture.controls.authenticationLevel = "single_factor";
    const exchange = (payload: object) =>
      api.inject({
        method: "POST",
        url: "/v1/staff/auth/clerk/session",
        headers: {
          origin: STAFF_ORIGIN,
          "sec-fetch-site": "same-origin",
          authorization: "Bearer clerk.session.fixture",
        },
        payload,
      });
    try {
      fixture.controls.clerkSubject = "user_OtherFixture";
      expect((await exchange({})).statusCode).toBe(401);
      expect((await exchange({ signup: SIGNUP_DETAILS })).statusCode).toBe(401);
      expect(fixture.controls.signupDetails).toEqual([]);

      fixture.controls.clerkSubject = CLERK_TEST_SUBJECT;
      const setup = await exchange({});
      expect(setup.statusCode).toBe(409);
      expect(setup.json()).toEqual({ code: "clinic_setup_required" });
      const registration = await exchange({ signup: SIGNUP_DETAILS });
      expect(registration.statusCode).toBe(200);
      expect(registration.json()).toEqual({
        workspace_path: `/staff?organization=${ORGANIZATION_A}`,
      });
      expect(fixture.controls.signupDetails).toEqual([SIGNUP_DETAILS]);
    } finally {
      await api.close();
      await fixture.api.close();
    }
  });

  it("denies Clerk onboarding without verified email or a trusted browser origin", async () => {
    const fixture = createFixture(true, true);
    fixture.controls.verifiedEmail = null;
    try {
      const request = {
        method: "POST" as const,
        url: "/v1/staff/auth/clerk/session",
        payload: { signup: SIGNUP_DETAILS },
      };
      const headers = {
        "sec-fetch-site": "same-origin",
        authorization: "Bearer clerk.session.fixture",
      };
      const unverified = await fixture.api.inject({
        ...request,
        headers: { ...headers, origin: STAFF_ORIGIN },
      });
      expect(unverified.statusCode).toBe(401);
      const foreign = await fixture.api.inject({
        ...request,
        headers: { ...headers, origin: "https://foreign.example.test" },
      });
      expect(foreign.statusCode).toBe(403);
      expect(fixture.controls.signupDetails).toEqual([]);
    } finally {
      await fixture.api.close();
    }
  });

  it.each(["production", "staging"])("provisions and reopens the workspace in %s", async (mode) => {
    const staging = mode === "staging";
    const fixture = createFixture(staging);
    fixture.controls.identityUser = null;
    if (staging) fixture.controls.authenticationLevel = "single_factor";
    try {
      const callback = await finishSignup(fixture);
      expect(callback.statusCode).toBe(303);
      expect(callback.headers.location).toBe(`/staff?organization=${ORGANIZATION_A}`);
      expect(fixture.controls.authorizationPurposes).toEqual(["signup"]);
      expect(fixture.controls.signupDetails).toEqual([SIGNUP_DETAILS]);
      const staff = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/me",
        headers: {
          "x-organization-context": ORGANIZATION_A,
          cookie: cookieHeader([
            "__Host-lead-session",
            cookieValue(callback.headers, "__Host-lead-session"),
          ]),
        },
      });
      expect(staff.statusCode).toBe(200);
      const login = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/login?return_to=/staff",
      });
      const signedIn = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/callback?code=login-code&state=" + authorizationState(login.headers),
        headers: {
          cookie: cookieHeader([
            "__Host-lead-auth-transaction",
            cookieValue(login.headers, "__Host-lead-auth-transaction"),
          ]),
        },
      });
      expect(signedIn.headers.location).toBe(`/staff?organization=${ORGANIZATION_A}`);
      expect(fixture.controls.signupDetails).toHaveLength(1);
    } finally {
      await fixture.api.close();
    }
  });

  it.each(["unverified email", "missing MFA", "unverified staging email"] as const)(
    "writes nothing with %s",
    async (failure) => {
      const staging = failure === "unverified staging email";
      const fixture = createFixture(staging);
      if (failure !== "missing MFA") fixture.controls.verifiedEmail = null;
      if (failure !== "unverified email") fixture.controls.authenticationLevel = "single_factor";
      try {
        const callback = await finishSignup(fixture);
        expect(callback.statusCode).toBe(303);
        expect(callback.headers.location).toBe(
          failure === "missing MFA" ? "/signup?result=retry" : "/signup?result=verify-email",
        );
        expect(fixture.controls.signupDetails).toEqual([]);
        expect(
          setCookieLines(callback.headers).some((line) => line.startsWith("__Host-lead-session=")),
        ).toBe(false);
      } finally {
        await fixture.api.close();
      }
    },
  );

  it("rejects foreign origin and an explicitly supplied tenant before starting OIDC", async () => {
    const fixture = createFixture();
    try {
      const request = { method: "POST" as const, url: "/v1/staff/auth/signup" };
      const crossOrigin = await fixture.api.inject({
        ...request,
        headers: { origin: "https://other.example.test" },
        payload: SIGNUP_DETAILS,
      });
      expect(crossOrigin.statusCode).toBe(403);
      const suppliedTenant = await fixture.api.inject({
        ...request,
        headers: { origin: STAFF_ORIGIN },
        payload: { ...SIGNUP_DETAILS, organization_id: ORGANIZATION_B },
      });
      expect(suppliedTenant.statusCode).toBe(400);
      expect(fixture.controls.authorizationPurposes).toEqual([]);
    } finally {
      await fixture.api.close();
    }
  });

  it("requires a verified address for single-factor staging sign-in", async () => {
    const fixture = createFixture(true);
    fixture.controls.authenticationLevel = "single_factor";
    fixture.controls.verifiedEmail = null;
    try {
      const login = await fixture.api.inject({ method: "GET", url: "/v1/staff/auth/login" });
      const callback = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/callback?code=login-code&state=" + authorizationState(login.headers),
        headers: {
          cookie: cookieHeader([
            "__Host-lead-auth-transaction",
            cookieValue(login.headers, "__Host-lead-auth-transaction"),
          ]),
        },
      });
      expect(callback.headers.location).toBe("/signup?result=verify-email");
      expect(
        setCookieLines(callback.headers).some((line) => line.startsWith("__Host-lead-session=")),
      ).toBe(false);
    } finally {
      await fixture.api.close();
    }
  });
});

const establishSession = async (fixture: ReturnType<typeof createFixture>) => {
  const started = await fixture.api.inject({
    method: "GET",
    url: "/v1/staff/auth/login?return_to=%2Fdashboard",
  });
  const transaction = cookieValue(started.headers, "__Host-lead-auth-transaction");
  const state = authorizationState(started.headers);
  const callback = await fixture.api.inject({
    headers: { cookie: cookieHeader(["__Host-lead-auth-transaction", transaction]) },
    method: "GET",
    url: "/v1/staff/auth/callback?code=synthetic&state=" + state,
  });
  return {
    callback,
    csrf: cookieValue(callback.headers, "__Host-lead-csrf"),
    session: cookieValue(callback.headers, "__Host-lead-session"),
  };
};

describe("Staging Clerk staff step-up", { timeout: 30_000 }, () => {
  it("rotates the current session only for fresh MFA from the same User and an active clinic membership", async () => {
    const fixture = createFixture(true, true);
    try {
      const established = await establishSession(fixture);
      const request = (headers: Readonly<Record<string, string>> = {}) =>
        fixture.api.inject({
          method: "POST",
          url: "/v1/staff/auth/clerk/step-up",
          headers: {
            cookie: cookieHeader(
              ["__Host-lead-session", established.session],
              ["__Host-lead-csrf", established.csrf],
            ),
            authorization: "Bearer clerk.session.fixture",
            origin: STAFF_ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-csrf-token": established.csrf,
            "x-organization-context": ORGANIZATION_A,
            ...headers,
          },
        });

      expect((await request({ cookie: "" })).statusCode).toBe(401);
      expect((await request({ origin: "https://other.example.test" })).statusCode).toBe(403);
      expect((await request({ "x-csrf-token": "x".repeat(43) })).statusCode).toBe(403);
      expect((await request({ "x-organization-context": ORGANIZATION_B })).statusCode).toBe(403);
      fixture.controls.membershipStatus = "suspended";
      expect((await request()).statusCode).toBe(403);
      fixture.controls.membershipStatus = "active";
      fixture.controls.identityUser = OTHER_USER_ID;
      expect((await request()).statusCode).toBe(403);
      fixture.controls.identityUser = USER_ID;
      fixture.controls.verifiedEmail = null;
      expect((await request()).statusCode).toBe(401);
      fixture.controls.verifiedEmail = "person@example.test";

      fixture.controls.authenticationLevel = "single_factor";
      const singleFactor = await request();
      expect(singleFactor.statusCode).toBe(403);
      expect(singleFactor.json()).toEqual({
        clerk_error: {
          type: "forbidden",
          reason: "reverification-error",
          metadata: { reverification: "strict_mfa" },
        },
      });
      fixture.controls.authenticationLevel = "mfa";
      fixture.controls.clerkAuthenticationTime = new Date(
        NOW.getTime() - SESSION_POLICY.stepUpFreshnessMilliseconds,
      );
      expect((await request()).statusCode).toBe(403);
      expect(fixture.controls.rotationCount).toBe(0);

      fixture.controls.clerkAuthenticationTime = NOW;
      const accepted = await request();
      expect(accepted.statusCode).toBe(204);
      expect(accepted.headers["cache-control"]).toBe("no-store");
      expect(cookieValue(accepted.headers, "__Host-lead-csrf")).toBe(ROTATED_CSRF);
      expect(fixture.controls.rotationCount).toBe(1);
      expect((await request()).statusCode).toBe(401);

      const elevated = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/session",
        headers: {
          cookie: cookieHeader([
            "__Host-lead-session",
            cookieValue(accepted.headers, "__Host-lead-session"),
          ]),
        },
      });
      expect(elevated.statusCode).toBe(200);
      expect(elevated.json()).toMatchObject({
        assurance: "mfa",
        assurance_fresh: true,
        session_id: ROTATED_SESSION_ID,
        user_id: USER_ID,
      });
    } finally {
      await fixture.api.close();
    }
  });

  it("keeps the Clerk step-up exchange disabled outside staging", async () => {
    const fixture = createFixture(false, true);
    try {
      const response = await fixture.api.inject({
        method: "POST",
        url: "/v1/staff/auth/clerk/step-up",
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await fixture.api.close();
    }
  });
});

describe("S6.6 Fastify staff browser authentication", { timeout: 30_000 }, () => {
  it("returns only the currently authorized active organization context from private /me", async () => {
    const fixture = createFixture();
    const established = await establishSession(fixture);
    const response = await fixture.api.inject({
      headers: {
        cookie: cookieHeader(["__Host-lead-session", established.session]),
        "x-organization-context": ORGANIZATION_A,
      },
      method: "GET",
      url: "/v1/staff/me",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      data: {
        active_organization: {
          membership_id: MEMBERSHIP_ID,
          organization_id: ORGANIZATION_A,
          role: "owner",
          sensitive_fields_visible: true,
        },
        user_id: USER_ID,
      },
    });
    expect(JSON.stringify(response.json())).not.toContain("clientSecret");

    const other = await fixture.api.inject({
      headers: {
        cookie: cookieHeader(["__Host-lead-session", established.session]),
        "x-organization-context": ORGANIZATION_B,
      },
      method: "GET",
      url: "/v1/staff/me",
    });
    expect(other.statusCode).toBe(403);
  });

  it("fails /me closed for suspended membership and derives sensitive visibility server-side", async () => {
    const fixture = createFixture();
    const established = await establishSession(fixture);
    fixture.controls.membershipRole = "analyst";
    const analyst = await fixture.api.inject({
      headers: {
        cookie: cookieHeader(["__Host-lead-session", established.session]),
        "x-organization-context": ORGANIZATION_A,
      },
      method: "GET",
      url: "/v1/staff/me",
    });
    expect(analyst.statusCode).toBe(200);
    expect(analyst.json()).toMatchObject({
      data: { active_organization: { sensitive_fields_visible: false } },
    });
    fixture.controls.membershipStatus = "suspended";
    const suspended = await fixture.api.inject({
      headers: {
        cookie: cookieHeader(["__Host-lead-session", established.session]),
        "x-organization-context": ORGANIZATION_A,
      },
      method: "GET",
      url: "/v1/staff/me",
    });
    expect(suspended.statusCode).toBe(403);
  });

  it("initiates login at the trusted issuer with a hardened, short-lived transaction cookie", async () => {
    const fixture = createFixture();
    try {
      const response = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/login?return_to=https%3A%2F%2Fattacker.test",
      });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toMatch(/^https:\/\/tenant\.auth0\.example\/authorize\?/u);
      const cookie = setCookieLines(response.headers).find((line) =>
        line.startsWith("__Host-lead-auth-transaction="),
      );
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("Max-Age=1800");
      expect(cookie).not.toContain("Domain=");
    } finally {
      await fixture.api.close();
    }
  });

  it("forces fresh provider authentication only for an explicit recovery login", async () => {
    const fixture = createFixture();
    const returnPath = `/staff?organization=${ORGANIZATION_A}`;
    try {
      const recovery = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/login?reauthenticate=true&return_to=" + encodeURIComponent(returnPath),
      });
      expect(recovery.statusCode).toBe(302);
      expect(fixture.controls.authorizationPurposes).toEqual(["reauthenticate"]);

      const callback = await fixture.api.inject({
        headers: {
          cookie: cookieHeader([
            "__Host-lead-auth-transaction",
            cookieValue(recovery.headers, "__Host-lead-auth-transaction"),
          ]),
        },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + authorizationState(recovery.headers),
      });
      expect(callback.statusCode).toBe(303);
      expect(callback.headers.location).toBe(returnPath);

      await fixture.api.inject({ method: "GET", url: "/v1/staff/auth/login" });
      expect(fixture.controls.authorizationPurposes).toEqual(["reauthenticate", "login"]);
    } finally {
      await fixture.api.close();
    }
  });

  it("validates callback state, creates an application session, and emits hardened cookies", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      expect(established.callback.statusCode).toBe(303);
      expect(established.callback.headers.location).toBe("/dashboard");
      const lines = setCookieLines(established.callback.headers);
      const sessionCookie = lines.find((line) => line.startsWith("__Host-lead-session="));
      const csrfCookie = lines.find((line) => line.startsWith("__Host-lead-csrf="));
      expect(sessionCookie).toContain("HttpOnly");
      expect(sessionCookie).toContain("Secure");
      expect(sessionCookie).toContain("SameSite=Lax");
      expect(sessionCookie).not.toContain("Domain=");
      expect(csrfCookie).not.toContain("HttpOnly");
      expect(lines.join("\n")).not.toContain("header.payload.signature");
      expect(lines.join("\n")).not.toContain(VERIFIER);
    } finally {
      await fixture.api.close();
    }
  });

  it("returns an authenticated owner to the exact organization-bound workspace", async () => {
    const fixture = createFixture();
    const returnPath = `/staff?organization=${ORGANIZATION_A}`;
    try {
      const started = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/login?return_to=" + encodeURIComponent(returnPath),
      });
      const callback = await fixture.api.inject({
        headers: {
          cookie: cookieHeader([
            "__Host-lead-auth-transaction",
            cookieValue(started.headers, "__Host-lead-auth-transaction"),
          ]),
        },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + authorizationState(started.headers),
      });
      expect(callback.statusCode).toBe(303);
      expect(callback.headers.location).toBe(returnPath);
      expect(cookieValue(callback.headers, "__Host-lead-session")).toBeTruthy();
    } finally {
      await fixture.api.close();
    }
  });

  it("prevents session fixation by revoking and replacing an existing application session", async () => {
    const fixture = createFixture();
    try {
      const existing = await establishSession(fixture);
      const started = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-session", existing.session]) },
        method: "GET",
        url: "/v1/staff/auth/login",
      });
      const transaction = cookieValue(started.headers, "__Host-lead-auth-transaction");
      const callback = await fixture.api.inject({
        headers: {
          cookie: cookieHeader(
            ["__Host-lead-auth-transaction", transaction],
            ["__Host-lead-session", existing.session],
          ),
        },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + authorizationState(started.headers),
      });
      expect(callback.statusCode).toBe(303);
      expect(fixture.controls.revokedTokens).toContain(SESSION_TOKEN);
      expect(cookieValue(callback.headers, "__Host-lead-session")).not.toBe(existing.session);
    } finally {
      await fixture.api.close();
    }
  });

  it("clears stale callback state into a local re-authentication path", async () => {
    const fixture = createFixture();
    try {
      const missingTransaction = await fixture.api.inject({
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + "x".repeat(43),
      });
      expect(missingTransaction.statusCode).toBe(303);
      expect(missingTransaction.headers.location).toBe("/staff?auth=reauthenticate");
      expect(missingTransaction.body).not.toContain("transaction_cookie_missing");
      const cleared = setCookieLines(missingTransaction.headers);
      for (const name of [
        "__Host-lead-auth-transaction",
        "__Host-lead-csrf",
        "__Host-lead-invitation-proof",
        "__Host-lead-session",
      ]) {
        expect(cleared.some((line) => line.startsWith(name + "="))).toBe(true);
      }

      const started = await fixture.api.inject({ method: "GET", url: "/v1/staff/auth/login" });
      const transaction = cookieValue(started.headers, "__Host-lead-auth-transaction");
      const state = authorizationState(started.headers);
      const mismatch = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-auth-transaction", transaction]) },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + "x".repeat(43),
      });
      expect(mismatch.statusCode).toBe(303);
      expect(mismatch.headers.location).toBe("/staff?auth=reauthenticate");
      const duplicate = await fixture.api.inject({
        headers: {
          cookie:
            "__Host-lead-auth-transaction=" +
            transaction +
            "; __Host-lead-auth-transaction=" +
            transaction,
        },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + state,
      });
      expect(duplicate.statusCode).toBe(303);
      expect(duplicate.headers.location).toBe("/staff?auth=reauthenticate");
    } finally {
      await fixture.api.close();
    }
    const noMfa = createFixture();
    noMfa.controls.authenticationLevel = "single_factor";
    try {
      const started = await noMfa.api.inject({ method: "GET", url: "/v1/staff/auth/login" });
      const transaction = cookieValue(started.headers, "__Host-lead-auth-transaction");
      const state = authorizationState(started.headers);
      const response = await noMfa.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-auth-transaction", transaction]) },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + state,
      });
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe("/staff?auth=reauthenticate");
      expect(cookieValue(response.headers, "__Host-lead-session")).toBe("");
    } finally {
      await noMfa.api.close();
    }
    const replayed = createFixture();
    try {
      const started = await replayed.api.inject({ method: "GET", url: "/v1/staff/auth/login" });
      const transaction = cookieValue(started.headers, "__Host-lead-auth-transaction");
      const state = authorizationState(started.headers);
      const request = {
        headers: { cookie: cookieHeader(["__Host-lead-auth-transaction", transaction]) },
        method: "GET" as const,
        url: "/v1/staff/auth/callback?code=x&state=" + state,
      };
      expect((await replayed.api.inject(request)).statusCode).toBe(303);
      const replay = await replayed.api.inject(request);
      expect(replay.statusCode).toBe(303);
      expect(replay.headers.location).toBe("/staff?auth=reauthenticate");
    } finally {
      await replayed.api.close();
    }
  });

  it("does not email-auto-link an unknown issuer+subject during ordinary login", async () => {
    const fixture = createFixture();
    fixture.controls.identityUser = null;
    try {
      const started = await fixture.api.inject({ method: "GET", url: "/v1/staff/auth/login" });
      const transaction = cookieValue(started.headers, "__Host-lead-auth-transaction");
      const response = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-auth-transaction", transaction]) },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + authorizationState(started.headers),
      });
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe("/staff?auth=denied");
      expect(cookieValue(response.headers, "__Host-lead-session")).toBe("");
    } finally {
      await fixture.api.close();
    }
  });

  it("returns a failed owner verification to just the configured clinic pilot", async () => {
    const fixture = createFixture(true, true);
    fixture.controls.identityUser = null;
    const api = createApi({
      staffAuth: {
        ...fixture.dependencies,
        clerkPreviewOnly: true,
        clerkOwnerLink: { organizationId: ORGANIZATION_A, link: () => Promise.resolve() },
      },
    });
    try {
      for (const [organizationId, expected] of [
        [ORGANIZATION_A, `/sign-in?organization=${ORGANIZATION_A}&mode=link&auth=denied`],
        [ORGANIZATION_B, "/staff?auth=denied"],
      ] as const) {
        const returnPath = `/sign-in?organization=${organizationId}&mode=link`;
        const started = await api.inject({
          method: "GET",
          url: "/v1/staff/auth/login?return_to=" + encodeURIComponent(returnPath),
        });
        const response = await api.inject({
          headers: {
            cookie: cookieHeader([
              "__Host-lead-auth-transaction",
              cookieValue(started.headers, "__Host-lead-auth-transaction"),
            ]),
          },
          method: "GET",
          url: "/v1/staff/auth/callback?code=x&state=" + authorizationState(started.headers),
        });
        expect(response.statusCode).toBe(303);
        expect(response.headers.location).toBe(expected);
        expect(cookieValue(response.headers, "__Host-lead-session")).toBe("");
      }
    } finally {
      await api.close();
      await fixture.api.close();
    }
  });

  it("returns principal-only session status without tenant or permission authority", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      const response = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-session", established.session]) },
        method: "GET",
        url: "/v1/staff/auth/session",
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ authenticated: true, user_id: USER_ID });
      expect(response.body).not.toContain("organization_id");
      expect(response.body).not.toContain("permissions");
      expect(response.body).not.toContain("csrf");
    } finally {
      await fixture.api.close();
    }
  });

  it("delivers S6.3 periodic rotation by replacing both browser credentials", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      fixture.controls.rotationDue = true;
      const response = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-session", established.session]) },
        method: "GET",
        url: "/v1/staff/auth/session",
      });
      expect(response.statusCode).toBe(200);
      expect(fixture.controls.rotationCount).toBe(1);
      expect(cookieValue(response.headers, "__Host-lead-csrf")).toBe(ROTATED_CSRF);
      expect(cookieValue(response.headers, "__Host-lead-session")).not.toBe(established.session);
    } finally {
      await fixture.api.close();
    }
  });

  it("validates the current CSRF proof before rotating a due mutation session", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      fixture.controls.rotationDue = true;
      const baseHeaders = {
        cookie: cookieHeader(
          ["__Host-lead-session", established.session],
          ["__Host-lead-csrf", established.csrf],
        ),
        origin: STAFF_ORIGIN,
        "sec-fetch-site": "same-origin",
      };
      const denied = await fixture.api.inject({
        body: {},
        headers: { ...baseHeaders, "x-csrf-token": "x".repeat(43) },
        method: "POST",
        url: "/v1/staff/auth/step-up",
      });
      expect(denied.statusCode).toBe(403);
      expect(fixture.controls.rotationCount).toBe(0);

      const allowed = await fixture.api.inject({
        body: {},
        headers: { ...baseHeaders, "x-csrf-token": established.csrf },
        method: "POST",
        url: "/v1/staff/auth/step-up",
      });
      expect(allowed.statusCode).toBe(302);
      expect(fixture.controls.rotationCount).toBe(1);
      expect(cookieValue(allowed.headers, "__Host-lead-csrf")).toBe(ROTATED_CSRF);
    } finally {
      await fixture.api.close();
    }
  });

  it("enforces session-bound CSRF, exact Origin, Fetch Metadata, and local revocation on logout", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      const baseHeaders = {
        cookie: cookieHeader(
          ["__Host-lead-session", established.session],
          ["__Host-lead-csrf", established.csrf],
        ),
        origin: STAFF_ORIGIN,
        "sec-fetch-site": "same-origin",
      };
      const missingOriginHeaders = {
        cookie: baseHeaders.cookie,
        "sec-fetch-site": "same-origin",
        "x-csrf-token": established.csrf,
      };
      for (const headers of [
        baseHeaders,
        missingOriginHeaders,
        {
          ...baseHeaders,
          origin: "https://staff.example.test.attacker.test",
          "x-csrf-token": established.csrf,
        },
        { ...baseHeaders, "sec-fetch-site": "cross-site", "x-csrf-token": established.csrf },
        { ...baseHeaders, "x-csrf-token": "x".repeat(43) },
      ]) {
        const response = await fixture.api.inject({
          headers,
          method: "POST",
          url: "/v1/staff/auth/logout",
        });
        expect(response.statusCode).toBe(403);
      }
      const response = await fixture.api.inject({
        headers: { ...baseHeaders, "x-csrf-token": established.csrf },
        method: "POST",
        url: "/v1/staff/auth/logout",
      });
      expect(response.statusCode).toBe(204);
      expect(fixture.controls.revokedTokens).toContain(SESSION_TOKEN);
      const stale = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-session", established.session]) },
        method: "GET",
        url: "/v1/staff/auth/session",
      });
      expect(stale.statusCode).toBe(401);
      expect(cookieValue(stale.headers, "__Host-lead-session")).toBe("");
      expect(cookieValue(stale.headers, "__Host-lead-csrf")).toBe("");
    } finally {
      await fixture.api.close();
    }
  });

  it("uses deny-by-default staff CORS without reflecting widget or confused origins", async () => {
    const fixture = createFixture();
    try {
      const allowed = await fixture.api.inject({
        headers: { origin: STAFF_ORIGIN },
        method: "GET",
        url: "/v1/staff/auth/login",
      });
      expect(allowed.headers["access-control-allow-origin"]).toBe(STAFF_ORIGIN);
      expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
      for (const origin of [
        "https://widget.example.test",
        "https://staff.example.test.attacker.test",
        "http://staff.example.test",
        "null",
      ]) {
        const denied = await fixture.api.inject({
          headers: { origin },
          method: "GET",
          url: "/v1/staff/auth/login",
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
      }
    } finally {
      await fixture.api.close();
    }
  });

  it("revalidates Membership on organization selection and rotates session plus CSRF", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      const headers = {
        cookie: cookieHeader(
          ["__Host-lead-session", established.session],
          ["__Host-lead-csrf", established.csrf],
        ),
        origin: STAFF_ORIGIN,
        "sec-fetch-site": "same-origin",
        "x-csrf-token": established.csrf,
      };
      const denied = await fixture.api.inject({
        body: { organization_id: ORGANIZATION_B, role: "owner" },
        headers,
        method: "POST",
        url: "/v1/staff/auth/organization",
      });
      expect(denied.statusCode).toBe(403);
      const allowed = await fixture.api.inject({
        body: { organization_id: ORGANIZATION_A, role: "analyst" },
        headers,
        method: "POST",
        url: "/v1/staff/auth/organization",
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toMatchObject({ organization_id: ORGANIZATION_A, role: "owner" });
      expect(fixture.controls.rotationCount).toBe(1);
      expect(cookieValue(allowed.headers, "__Host-lead-csrf")).toBe(ROTATED_CSRF);
    } finally {
      await fixture.api.close();
    }
  });

  it.each([false, true])(
    "binds fresh step-up and rotates both credentials (JSON navigation: %s)",
    async (jsonNavigation) => {
      const fixture = createFixture();
      try {
        const established = await establishSession(fixture);
        const initiated = await fixture.api.inject({
          body: { return_to: "/settings/security" },
          headers: {
            ...(jsonNavigation ? { accept: "application/json" } : {}),
            cookie: cookieHeader(
              ["__Host-lead-session", established.session],
              ["__Host-lead-csrf", established.csrf],
            ),
            origin: STAFF_ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-csrf-token": established.csrf,
          },
          method: "POST",
          url: "/v1/staff/auth/step-up",
        });
        expect(initiated.statusCode).toBe(jsonNavigation ? 200 : 302);
        const transaction = cookieValue(initiated.headers, "__Host-lead-auth-transaction");
        const navigation: unknown = jsonNavigation ? initiated.json() : null;
        if (jsonNavigation) expect(initiated.headers["cache-control"]).toBe("no-store");
        const state = isSchemaValue(StaffStepUpNavigationSchema, navigation)
          ? authorizationState({ location: navigation.authorization_url })
          : authorizationState(initiated.headers);
        const callback = await fixture.api.inject({
          headers: {
            cookie: cookieHeader(
              ["__Host-lead-auth-transaction", transaction],
              ["__Host-lead-session", established.session],
            ),
          },
          method: "GET",
          url: "/v1/staff/auth/callback?code=x&state=" + state,
        });
        expect(callback.statusCode).toBe(303);
        expect(callback.headers.location).toBe("/settings/security");
        expect(fixture.controls.rotationCount).toBe(1);
        expect(cookieValue(callback.headers, "__Host-lead-csrf")).toBe(ROTATED_CSRF);
      } finally {
        await fixture.api.close();
      }
    },
  );

  it("denies a step-up User swap", async () => {
    const fixture = createFixture();
    try {
      const established = await establishSession(fixture);
      const initiated = await fixture.api.inject({
        body: {},
        headers: {
          cookie: cookieHeader(
            ["__Host-lead-session", established.session],
            ["__Host-lead-csrf", established.csrf],
          ),
          origin: STAFF_ORIGIN,
          "sec-fetch-site": "same-origin",
          "x-csrf-token": established.csrf,
        },
        method: "POST",
        url: "/v1/staff/auth/step-up",
      });
      fixture.controls.identityUser = OTHER_USER_ID;
      const transaction = cookieValue(initiated.headers, "__Host-lead-auth-transaction");
      const state = authorizationState(initiated.headers);
      const callback = await fixture.api.inject({
        headers: {
          cookie: cookieHeader(
            ["__Host-lead-auth-transaction", transaction],
            ["__Host-lead-session", established.session],
          ),
        },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + state,
      });
      expect(callback.statusCode).toBe(403);
      expect(fixture.controls.rotationCount).toBe(0);
    } finally {
      await fixture.api.close();
    }
  });

  it("onboards only through the explicit invitation proof and binds the authoritative organization", async () => {
    const fixture = createFixture();
    try {
      const initiated = await fixture.api.inject({
        body: {
          invitation_token: INVITATION_TOKEN,
          organization_id: ORGANIZATION_A,
          role: "owner",
        },
        headers: { origin: STAFF_ORIGIN, "sec-fetch-site": "same-origin" },
        method: "POST",
        url: "/v1/staff/auth/invitation",
      });
      const transaction = cookieValue(initiated.headers, "__Host-lead-auth-transaction");
      const state = authorizationState(initiated.headers);
      const callback = await fixture.api.inject({
        headers: { cookie: cookieHeader(["__Host-lead-auth-transaction", transaction]) },
        method: "GET",
        url: "/v1/staff/auth/callback?code=x&state=" + state,
      });
      const proof = cookieValue(callback.headers, "__Host-lead-invitation-proof");
      const accepted = await fixture.api.inject({
        body: {
          invitation_token: INVITATION_TOKEN,
          organization_id: ORGANIZATION_B,
          role: "analyst",
        },
        headers: {
          cookie: cookieHeader(["__Host-lead-invitation-proof", proof]),
          origin: STAFF_ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        method: "POST",
        url: "/v1/staff/auth/invitation/accept",
      });
      expect(accepted.statusCode).toBe(200);
      expect(fixture.controls.acceptedOrganizations).toEqual([ORGANIZATION_A]);
      expect(
        setCookieLines(accepted.headers).some((line) => line.startsWith("__Host-lead-session=")),
      ).toBe(true);
    } finally {
      await fixture.api.close();
    }
  });

  it("provides a finite-permission framework authorization seam that reloads Membership", async () => {
    const fixture = createFixture();
    const authenticated = session();
    await expect(
      authorizeOrganizationOperation(
        authenticated,
        ORGANIZATION_A,
        "organization.read",
        fixture.dependencies.authorizationResolver,
      ),
    ).resolves.toMatchObject({ organizationId: ORGANIZATION_A, role: "owner" });
    await expect(
      authorizeOrganizationOperation(
        authenticated,
        ORGANIZATION_B,
        "organization.read",
        fixture.dependencies.authorizationResolver,
      ),
    ).rejects.toThrow();
    await fixture.api.close();
  });
});

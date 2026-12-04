import {
  OidcCredentialInvalidError,
  OidcProviderUnavailableError,
  canonicalizeInvitationEmailTarget,
  restoreValidatedOidcIdentity,
  type ValidatedOidcIdentity,
} from "@lead-agent/security";
import { createRemoteJWKSet, customFetch, errors as joseErrors, jwtVerify } from "jose";

export interface ClerkStaffSessionVerifier {
  verify(token: string): Promise<
    Readonly<{
      identity: ValidatedOidcIdentity;
      authenticationLevel: "mfa" | "single_factor";
      authenticationTime: Date;
      verifiedEmailTarget: string | null;
    }>
  >;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;

const lookupVerifiedEmail = async (
  userId: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<string | null> => {
  let profile: unknown;
  try {
    const response = await fetchImpl(
      `https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`,
      {
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new OidcProviderUnavailableError();
    profile = await response.json();
  } catch {
    throw new OidcProviderUnavailableError();
  }
  const user = asRecord(profile);
  if (user?.["id"] !== userId || user["banned"] === true || user["locked"] === true) return null;
  const primaryId = user["primary_email_address_id"];
  const addresses = user["email_addresses"];
  if (typeof primaryId !== "string" || !Array.isArray(addresses)) return null;
  for (const candidate of addresses as unknown[]) {
    const address = asRecord(candidate);
    if (address?.["id"] !== primaryId) continue;
    if (asRecord(address["verification"])?.["status"] !== "verified") return null;
    const email = address["email_address"];
    if (typeof email !== "string") return null;
    try {
      return canonicalizeInvitationEmailTarget(email);
    } catch {
      return null;
    }
  }
  return null;
};

export const createClerkStaffSessionVerifier = (
  config: Readonly<{ issuer: string; staffOrigin: string; apiKey: string }>,
  dependencies: Readonly<{ fetch?: typeof fetch; clock?: () => Date }> = {},
): ClerkStaffSessionVerifier => {
  const issuer = new URL(config.issuer);
  const web = new URL(config.staffOrigin);
  if (
    issuer.protocol !== "https:" ||
    issuer.origin !== config.issuer ||
    web.origin !== config.staffOrigin ||
    !["https:", "http:"].includes(web.protocol) ||
    (web.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(web.hostname)) ||
    !/^sk_(?:test|live)_[A-Za-z0-9_-]{10,512}$/u.test(config.apiKey)
  )
    throw new TypeError("Invalid Clerk staff authentication configuration");

  const fetchImpl = dependencies.fetch ?? fetch;
  const clock = dependencies.clock ?? (() => new Date());
  const jwks = createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer), {
    [customFetch]: (url, init) => fetchImpl(url, { ...init, redirect: "error" }),
    timeoutDuration: 5_000,
  });

  return Object.freeze({
    verify: async (token: string) => {
      if (token.length > 32_768 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token))
        throw new OidcCredentialInvalidError();
      const now = clock();
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ["RS256"],
        issuer: issuer.origin,
        currentDate: now,
        requiredClaims: ["exp", "nbf", "iat", "sub", "sid", "azp", "fva"],
        clockTolerance: 5,
        maxTokenAge: 120,
      }).catch((error: unknown) => {
        if (
          error instanceof joseErrors.JWKSTimeout ||
          error instanceof joseErrors.JWKSInvalid ||
          error instanceof TypeError
        ) {
          throw new OidcProviderUnavailableError();
        }
        throw new OidcCredentialInvalidError();
      });
      const userId = payload.sub;
      const sessionId = payload["sid"];
      const factors: unknown = payload["fva"];
      const status = payload["sts"];
      if (
        typeof userId !== "string" ||
        !/^user_[A-Za-z0-9]{1,128}$/u.test(userId) ||
        typeof sessionId !== "string" ||
        !/^sess_[A-Za-z0-9]{1,128}$/u.test(sessionId) ||
        payload["azp"] !== config.staffOrigin ||
        (status !== undefined && status !== "active") ||
        !Array.isArray(factors) ||
        factors.length !== 2
      )
        throw new OidcCredentialInvalidError();
      const factorAges: readonly unknown[] = factors;
      const [passwordAge, secondFactorAge] = factorAges;
      if (
        typeof passwordAge !== "number" ||
        !Number.isSafeInteger(passwordAge) ||
        passwordAge < 0 ||
        typeof secondFactorAge !== "number" ||
        !Number.isSafeInteger(secondFactorAge) ||
        secondFactorAge < -1 ||
        typeof payload.iat !== "number" ||
        !Number.isSafeInteger(payload.iat)
      )
        throw new OidcCredentialInvalidError();
      const mfa = secondFactorAge >= 0;
      // Clerk reports whole minutes. Use the older bound to avoid overstating freshness.
      const ageMinutes = mfa ? Math.max(passwordAge, secondFactorAge) : passwordAge;
      const authenticationTime = new Date((payload.iat - (ageMinutes + 1) * 60) * 1_000);
      if (!Number.isFinite(authenticationTime.getTime())) throw new OidcCredentialInvalidError();
      return {
        identity: restoreValidatedOidcIdentity({ issuer: issuer.origin, subject: userId }),
        authenticationLevel: mfa ? ("mfa" as const) : ("single_factor" as const),
        authenticationTime,
        verifiedEmailTarget: await lookupVerifiedEmail(userId, config.apiKey, fetchImpl),
      };
    },
  });
};

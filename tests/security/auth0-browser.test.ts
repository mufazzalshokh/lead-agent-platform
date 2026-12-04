import { createHash } from "node:crypto";

import { createStaffWebAuthConfig } from "../../packages/config/src/index.js";
import {
  BrowserOidcCallbackInvalidError,
  createAuth0BrowserOidcClientForTests,
} from "../../packages/integrations/src/identity/auth0-browser.js";
import {
  OidcCredentialInvalidError,
  OidcProviderUnavailableError,
} from "../../packages/security/src/index.js";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";

const ISSUER = "https://tenant.auth0.example/";
const CLIENT_ID = "staff-client";
const CALLBACK = "https://staff.example.test/v1/staff/auth/callback";
const MULTI_FACTOR_AUTHENTICATION_CONTEXT =
  "http://schemas.openid.net/pape/policies/2007/06/multi-factor";

const configurationInput = {
  browserEnvelopeKey: Buffer.alloc(32, 1).toString("base64url"),
  callbackUri: CALLBACK,
  clientId: CLIENT_ID,
  clientSecret: "server-only-test-value",
  environment: "test",
  invitationTargetEncryptionKey: Buffer.alloc(32, 2).toString("base64url"),
  invitationTargetLookupKey: Buffer.alloc(32, 3).toString("base64url"),
  issuer: ISSUER,
  requireMfa: true,
  staffAllowedOrigins: ["https://staff.example.test"],
  staffApplicationOrigin: "https://staff.example.test",
};
const configuration = createStaffWebAuthConfig(configurationInput);

describe("S6.6 Auth0 Authorization Code + PKCE client", () => {
  it("generates independent state, nonce, and S256 PKCE authorization requests", async () => {
    const unavailableFetch: Parameters<typeof createAuth0BrowserOidcClientForTests>[1] = () =>
      Promise.reject(new TypeError("network disabled"));
    const client = createAuth0BrowserOidcClientForTests(configuration, unavailableFetch);
    const first = await client.begin("login");
    const second = await client.begin("login");
    const url = new URL(first.authorizationUrl);
    expect(url.origin + url.pathname).toBe("https://tenant.auth0.example/authorize");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(url.searchParams.get("scope")).toBe("openid profile email");
    expect(url.searchParams.get("acr_values")).toBe(MULTI_FACTOR_AUTHENTICATION_CONTEXT);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(first.codeVerifier, "ascii").digest("base64url"),
    );
    expect(first.state).not.toBe(second.state);
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.codeVerifier).not.toBe(second.codeVerifier);
    expect(url.searchParams.has("prompt")).toBe(false);

    const recovery = new URL((await client.begin("reauthenticate")).authorizationUrl);
    expect(recovery.searchParams.get("prompt")).toBe("login");
    const signup = new URL((await client.begin("signup")).authorizationUrl);
    expect(signup.searchParams.get("screen_hint")).toBe("signup");
    expect(signup.searchParams.get("prompt")).toBe("login");
    expect(signup.searchParams.get("acr_values")).toBe(MULTI_FACTOR_AUTHENTICATION_CONTEXT);
  });

  it("omits MFA only for staging sign-in and signup when simplified sign-in is enabled", async () => {
    const staging = createStaffWebAuthConfig({
      ...configurationInput,
      deploymentEnvironment: "staging",
      stagingSimpleSignIn: true,
    });
    const client = createAuth0BrowserOidcClientForTests(staging, () =>
      Promise.reject(new TypeError("network disabled")),
    );
    for (const purpose of ["login", "reauthenticate", "signup"] as const) {
      const authorization = new URL((await client.begin(purpose)).authorizationUrl);
      expect(authorization.searchParams.has("acr_values")).toBe(false);
    }
    for (const purpose of ["invitation", "step_up"] as const) {
      const authorization = new URL((await client.begin(purpose)).authorizationUrl);
      expect(authorization.searchParams.get("acr_values")).toBe(
        MULTI_FACTOR_AUTHENTICATION_CONTEXT,
      );
    }
  });

  it("validates the callback and returns only bounded authentication evidence", async () => {
    const keys = await generateKeyPair("RS256");
    const jwk = await exportJWK(keys.publicKey);
    const nowSeconds = Math.floor(Date.now() / 1_000);
    let observedVerifier: string | null = null;
    let expectedVerifier = "";
    let signedIdToken = "";
    const callbackFetch: Parameters<typeof createAuth0BrowserOidcClientForTests>[1] = (
      input,
      init,
    ) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const url = input;
      if (url.endsWith("/.well-known/jwks.json")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ keys: [{ ...jwk, alg: "RS256", kid: "test-key", use: "sig" }] }),
            { headers: { "content-type": "application/json" }, status: 200 },
          ),
        );
      }
      if (url !== "https://tenant.auth0.example/oauth/token") {
        return Promise.reject(new TypeError("unexpected network target"));
      }
      const requestBody = init?.body;
      if (typeof requestBody !== "string" && !(requestBody instanceof URLSearchParams)) {
        return Promise.reject(new TypeError("unexpected token request body"));
      }
      const body = new URLSearchParams(requestBody);
      observedVerifier = body.get("code_verifier");
      if (observedVerifier !== expectedVerifier) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "invalid_grant" }), {
            headers: { "content-type": "application/json" },
            status: 400,
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: "discarded-access-token",
            expires_in: 600,
            id_token: signedIdToken,
            token_type: "Bearer",
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
      );
    };
    const callbackClient = createAuth0BrowserOidcClientForTests(configuration, callbackFetch);
    const authorization = await callbackClient.begin("login");
    expectedVerifier = authorization.codeVerifier;
    signedIdToken = await new SignJWT({
      amr: ["pwd", "mfa"],
      auth_time: nowSeconds,
      email: "person@example.test",
      email_verified: true,
      nonce: authorization.nonce,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("auth0|verified-subject")
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 600)
      .sign(keys.privateKey);
    const evidence = await callbackClient.complete({
      callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
      codeVerifier: authorization.codeVerifier,
      expectedNonce: authorization.nonce,
      expectedState: authorization.state,
      maximumAgeSeconds: 43_200,
    });
    expect(observedVerifier).toBe(authorization.codeVerifier);
    expect(evidence).toMatchObject({
      authenticationLevel: "mfa",
      verifiedEmailTarget: "person@example.test",
    });
    expect(evidence).not.toHaveProperty("accessToken");
    expect(evidence).not.toHaveProperty("refreshToken");

    signedIdToken = await new SignJWT({
      amr: ["pwd", "sms"],
      auth_time: nowSeconds,
      email: "person@example.test",
      email_verified: true,
      mfa: true,
      nonce: authorization.nonce,
      roles: ["owner"],
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("auth0|verified-subject")
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 600)
      .sign(keys.privateKey);
    await expect(
      callbackClient.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).resolves.toMatchObject({ authenticationLevel: "single_factor" });

    signedIdToken = await new SignJWT({
      acr: MULTI_FACTOR_AUTHENTICATION_CONTEXT,
      auth_time: nowSeconds,
      email: "person@example.test",
      email_verified: true,
      nonce: authorization.nonce,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("auth0|verified-subject")
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 600)
      .sign(keys.privateKey);
    await expect(
      callbackClient.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).resolves.toMatchObject({ authenticationLevel: "mfa" });

    signedIdToken = await new SignJWT({
      auth_time: nowSeconds,
      nonce: authorization.nonce,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("auth0|verified-subject")
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 600)
      .sign(keys.privateKey);
    await expect(
      callbackClient.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).resolves.toMatchObject({ authenticationLevel: "single_factor" });

    signedIdToken = await new SignJWT({
      acr: MULTI_FACTOR_AUTHENTICATION_CONTEXT,
      amr: "mfa",
      auth_time: nowSeconds,
      nonce: authorization.nonce,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("auth0|verified-subject")
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + 600)
      .sign(keys.privateKey);
    await expect(
      callbackClient.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).rejects.toMatchObject({ failure: "callback_authentication_methods_invalid" });

    await expect(
      callbackClient.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: "x".repeat(43),
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).rejects.toMatchObject({ failure: "token_endpoint_invalid_grant" });
    await expect(
      callbackClient.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: "x".repeat(43),
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).rejects.toMatchObject({ failure: "oidc_claim_validation_failed" });
  });

  it("retains only finite diagnostics from rejected token responses", async () => {
    const client = createAuth0BrowserOidcClientForTests(configuration, () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: "invalid_client",
            error_description: "must-not-escape-sensitive-provider-detail",
          }),
          { headers: { "content-type": "application/json" }, status: 401 },
        ),
      ),
    );
    const authorization = await client.begin("login");
    const failure = await client
      .complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BrowserOidcCallbackInvalidError);
    expect(failure).toMatchObject({ failure: "token_endpoint_invalid_client" });
    expect(JSON.stringify(failure)).not.toContain("must-not-escape-sensitive-provider-detail");
  });

  it("fails closed before exchange when callback state is substituted", async () => {
    let calls = 0;
    const fetchImplementation: Parameters<typeof createAuth0BrowserOidcClientForTests>[1] = () => {
      calls += 1;
      return Promise.reject(new TypeError("network should not be reached"));
    };
    const client = createAuth0BrowserOidcClientForTests(configuration, fetchImplementation);
    const authorization = await client.begin("login");
    await expect(
      client.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + "x".repeat(43)),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).rejects.toBeInstanceOf(OidcCredentialInvalidError);
    expect(calls).toBe(0);
  });

  it("maps unavailable token transport to a safe provider-unavailable error", async () => {
    let requestSignal: AbortSignal | null = null;
    const client = createAuth0BrowserOidcClientForTests(configuration, (_input, init) => {
      requestSignal = init?.signal ?? null;
      return Promise.reject(new TypeError("fetch failed"));
    });
    const authorization = await client.begin("login");
    await expect(
      client.complete({
        callbackUrl: new URL(CALLBACK + "?code=synthetic&state=" + authorization.state),
        codeVerifier: authorization.codeVerifier,
        expectedNonce: authorization.nonce,
        expectedState: authorization.state,
        maximumAgeSeconds: 43_200,
      }),
    ).rejects.toBeInstanceOf(OidcProviderUnavailableError);
    expect(requestSignal).toBeInstanceOf(AbortSignal);
  });
});

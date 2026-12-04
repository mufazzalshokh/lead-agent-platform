import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import { createClerkStaffSessionVerifier } from "../../packages/integrations/src/identity/clerk-staff-session.js";
import { OidcCredentialInvalidError } from "../../packages/security/src/identity/errors.js";

const issuer = "https://stage.clerk.accounts.dev";
const staffOrigin = "https://staff.example.test";
const userId = "user_TestOwner123";
const apiKey = "sk_test_fixture_key_1234567890";
const now = new Date("2026-11-30T09:00:00Z");
const nowSeconds = Math.floor(now.getTime() / 1_000);
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Awaited<ReturnType<typeof exportJWK>>;

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  jwk = { ...(await exportJWK(keys.publicKey)), kid: "clerk-fixture" };
});

const token = (claims: Readonly<Record<string, unknown>> = {}) =>
  new SignJWT({
    iss: issuer,
    sub: userId,
    sid: "sess_TestSession123",
    azp: staffOrigin,
    fva: [0, -1],
    iat: nowSeconds,
    nbf: nowSeconds - 5,
    exp: nowSeconds + 60,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "clerk-fixture" })
    .sign(keys.privateKey);

const verifiedAddress = {
  id: "idn_primary",
  email_address: "owner@Example.test",
  verification: { status: "verified" },
};
const user = {
  id: userId,
  primary_email_address_id: "idn_primary",
  email_addresses: [verifiedAddress],
};
const verifier = (profile: Readonly<Record<string, unknown>>) =>
  createClerkStaffSessionVerifier(
    { issuer, staffOrigin, apiKey },
    {
      clock: () => now,
      fetch: (input, init) => {
        const { url } = new Request(input);
        if (url === issuer + "/.well-known/jwks.json") {
          expect(new Headers(init?.headers).get("authorization")).toBeNull();
          return Promise.resolve(Response.json({ keys: [jwk] }));
        }
        expect(url).toBe("https://api.clerk.com/v1/users/" + userId);
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + apiKey);
        expect(init?.redirect).toBe("error");
        return Promise.resolve(Response.json(profile));
      },
    },
  );

describe("Clerk staff session verification", () => {
  it("binds the exact Clerk issuer and subject and uses its verified primary address", async () => {
    const proof = await verifier({
      ...user,
      external_id: "untrusted-application-assignment",
    }).verify(await token());
    expect(proof.identity).toEqual({ issuer, subject: userId });
    expect(proof.verifiedEmailTarget).toBe("owner@example.test");
    expect(proof.authenticationLevel).toBe("single_factor");
  });

  it.each([
    { azp: "https://foreign.example.test" },
    { iss: "https://other.clerk.accounts.dev" },
    { exp: nowSeconds - 30 },
    { sts: "pending" },
    { fva: [0, null] },
  ])("rejects out-of-scope or incomplete session claims %j", async (claims) => {
    await expect(verifier(user).verify(await token(claims))).rejects.toBeInstanceOf(
      OidcCredentialInvalidError,
    );
  });

  it("requires verification of the actual primary address even when another address is verified", async () => {
    const proof = await verifier({
      ...user,
      primary_email_address_id: "idn_unverified",
      email_addresses: [
        verifiedAddress,
        { id: "idn_unverified", email_address: "other@example.test" },
      ],
    }).verify(await token());
    expect(proof.verifiedEmailTarget).toBeNull();
  });

  it("records the conservative age of both factors for sensitive actions", async () => {
    const proof = await verifier(user).verify(await token({ fva: [2, 1] }));
    expect(proof.authenticationLevel).toBe("mfa");
    expect(proof.authenticationTime).toEqual(new Date(now.getTime() - 3 * 60_000));
  });
});

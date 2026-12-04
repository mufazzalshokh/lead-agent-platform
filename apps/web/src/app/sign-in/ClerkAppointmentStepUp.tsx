"use client";

import { SignIn, useAuth, useClerk, useReverification, useUser } from "@clerk/nextjs";
import type { OrganizationId } from "@lead-agent/contracts";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { readCsrfCookie } from "../../lib/staff-ui";

export function ClerkAppointmentStepUp({
  organizationId,
}: Readonly<{ organizationId: OrganizationId }>) {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { user } = useUser();
  const { openUserProfile } = useClerk();
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = new URLSearchParams({ organization: organizationId });
  const workspacePath = `/staff?${query}`;
  const verificationPath = `/sign-in?${query}&mode=step-up`;

  const verify = useReverification(async (): Promise<unknown> => {
    const csrf = readCsrfCookie(document.cookie);
    if (csrf === null) throw new Error("Missing staff session");
    const token = await getToken({ skipCache: true });
    if (token === null) throw new Error("Missing Clerk session");
    const response = await fetch("/v1/staff/auth/clerk/step-up", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${token}`,
        "x-csrf-token": csrf,
        "x-organization-context": organizationId,
      },
    });
    if (response.status === 204) return true;
    // The hook prompts for MFA and retries once when the API requests reverification.
    if (response.status !== 403) return false;
    const hint: unknown = await response.json();
    return hint;
  });

  const verifyAndReturn = async () => {
    setPending(true);
    setError(null);
    try {
      if ((await verify()) !== true) throw new Error("Staff verification failed");
      router.replace(workspacePath);
    } catch {
      setError(
        "Verification did not finish. Use the Clerk account linked to this workspace and try again.",
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="staff-auth-shell">
      <section className="staff-auth-card">
        <h1>Verify to record a confirmation</h1>
        {!isLoaded ? (
          <p role="status">Opening Clerk…</p>
        ) : !isSignedIn ? (
          <SignIn routing="hash" withSignUp={false} forceRedirectUrl={verificationPath} />
        ) : user && !user.twoFactorEnabled ? (
          <>
            <p>
              Set up an authenticator app in your Clerk account’s Security settings, then return
              here.
            </p>
            <button className="primary-button" type="button" onClick={() => openUserProfile()}>
              Set up an authenticator
            </button>
          </>
        ) : (
          <button
            className="primary-button"
            type="button"
            disabled={pending || !user}
            onClick={() => void verifyAndReturn()}
          >
            {pending ? "Verifying…" : "Verify with Clerk"}
          </button>
        )}
        {error !== null && <p role="alert">{error}</p>}
        <a href={workspacePath}>Return to workspace</a>
      </section>
    </main>
  );
}

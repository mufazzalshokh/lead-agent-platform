"use client";

import { SignIn, useAuth, useClerk, useUser } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import {
  StaffMeResponseSchema,
  StaffStepUpNavigationSchema,
  isSchemaValue,
  type OrganizationId,
} from "@lead-agent/contracts";
import { useEffect, useState } from "react";

import {
  readCsrfCookie,
  readStaffMembershipRole,
  type StaffAuthRecovery,
} from "../../lib/staff-ui";

type OwnerState = "loading" | "sign-in" | "step-up" | "ready" | "error";

export function ClerkOwnerLink({
  organizationId,
  initialAuthRecovery,
}: Readonly<{ organizationId: OrganizationId; initialAuthRecovery: StaffAuthRecovery | null }>) {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { user } = useUser();
  const { signOut } = useClerk();
  const router = useRouter();
  const [owner, setOwner] = useState<OwnerState>("loading");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const signInPath = `/sign-in?organization=${encodeURIComponent(organizationId)}`;
  const linkPath = `${signInPath}&mode=link`;
  const legacySignIn = `/v1/staff/auth/login?reauthenticate=true&return_to=${encodeURIComponent(linkPath)}`;

  useEffect(() => {
    const controller = new AbortController();
    const checkOwner = async (): Promise<OwnerState> => {
      const response = await fetch("/v1/staff/me", {
        cache: "no-store",
        headers: { "x-organization-context": organizationId },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) return "sign-in";
      const profile: unknown = response.ok ? await response.json() : null;
      if (!isSchemaValue(StaffMeResponseSchema, profile)) return "error";
      if (readStaffMembershipRole(profile.data) !== "owner") return "sign-in";

      const session = await fetch("/v1/staff/auth/session", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (session.status === 401) return "sign-in";
      if (!session.ok) return "error";
      const proof: unknown = await session.json();
      return typeof proof === "object" &&
        proof !== null &&
        Reflect.get(proof, "assurance_fresh") === true
        ? "ready"
        : "step-up";
    };
    void checkOwner().then(
      (status) => {
        if (!controller.signal.aborted) setOwner(status);
      },
      () => {
        if (!controller.signal.aborted) setOwner("error");
      },
    );
    return () => controller.abort();
  }, [organizationId]);

  const verifyOwner = async () => {
    const csrf = readCsrfCookie(document.cookie);
    if (csrf === null) {
      window.location.assign(new URL(legacySignIn, window.location.origin).href);
      return;
    }
    setMessage(null);
    setPending(true);
    try {
      const response = await fetch("/v1/staff/auth/step-up", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ return_to: linkPath }),
      });
      const navigation: unknown = response.ok ? await response.json() : null;
      if (!isSchemaValue(StaffStepUpNavigationSchema, navigation)) throw new Error();
      const destination = new URL(navigation.authorization_url);
      if (destination.protocol !== "https:" || destination.username || destination.password)
        throw new Error();
      window.location.assign(destination.href);
    } catch {
      setMessage("Could not start owner verification. Try again.");
      setPending(false);
    }
  };

  const link = async () => {
    const csrf = readCsrfCookie(document.cookie);
    if (csrf === null) {
      setOwner("sign-in");
      return;
    }
    setMessage(null);
    setPending(true);
    try {
      const token = await getToken();
      if (token === null) throw new Error();
      const response = await fetch("/v1/staff/auth/clerk/link", {
        method: "POST",
        cache: "no-store",
        headers: { authorization: `Bearer ${token}`, "x-csrf-token": csrf },
      });
      if (response.status === 401) {
        setMessage("Verify your Clerk account again, then retry.");
      } else if (!response.ok) {
        const problem: unknown = await response.json().catch(() => null);
        if (
          typeof problem === "object" &&
          problem !== null &&
          Reflect.get(problem, "type") === "https://lead-agent.invalid/problems/step_up_required"
        ) {
          setOwner("step-up");
        } else {
          setMessage("Could not link this account to the clinic.");
        }
      } else {
        router.replace(signInPath);
      }
    } catch {
      setMessage("Could not link this account to the clinic. Try again.");
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="staff-auth-shell">
      {owner === "ready" && isLoaded && !isSignedIn ? (
        <SignIn
          routing="hash"
          withSignUp
          forceRedirectUrl={linkPath}
          signUpForceRedirectUrl={linkPath}
        />
      ) : (
        <section className="staff-auth-card">
          <h1>Link your Clerk account</h1>
          {owner === "loading" ? <p role="status">Checking clinic access…</p> : null}
          {owner === "sign-in" ? (
            <>
              {initialAuthRecovery === "denied" ? (
                <p>
                  Lead Agent could not match that sign-in to the clinic owner. Use the account that
                  created this clinic.
                </p>
              ) : initialAuthRecovery === "reauthenticate" ? (
                <p>
                  Owner verification could not be completed. Start a new sign-in from this page.
                </p>
              ) : null}
              <a href={legacySignIn}>Sign in as the current clinic owner</a>
            </>
          ) : null}
          {owner === "step-up" ? (
            <button
              className="primary-button"
              type="button"
              disabled={pending}
              onClick={() => void verifyOwner()}
            >
              Verify clinic ownership
            </button>
          ) : null}
          {owner === "ready" && isSignedIn ? (
            <>
              <p>
                Link {user?.primaryEmailAddress?.emailAddress ?? "your signed-in Clerk account"} to
                this clinic.
              </p>
              <button
                className="primary-button"
                type="button"
                disabled={pending}
                onClick={() => void link()}
              >
                Link account
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  void signOut({ redirectUrl: linkPath }).catch(() =>
                    setMessage("Could not switch the Clerk account."),
                  );
                }}
              >
                Switch Clerk account
              </button>
            </>
          ) : null}
          {owner === "error" ? (
            <p role="alert">Could not check clinic access. Refresh to try again.</p>
          ) : null}
          {message === null ? null : <p role="alert">{message}</p>}
        </section>
      )}
    </main>
  );
}

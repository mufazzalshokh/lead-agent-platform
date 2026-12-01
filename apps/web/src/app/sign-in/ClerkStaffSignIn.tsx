"use client";

import { SignIn, useAuth, useClerk } from "@clerk/nextjs";
import {
  StaffClerkSessionNavigationSchema,
  isSchemaValue,
  type StaffSignupInput,
} from "@lead-agent/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { ClinicSignupForm } from "../signup/ClinicSignupForm";

type SignInResult = Readonly<{ kind: "workspace"; path: string }> | Readonly<{ kind: "setup" }>;

export function ClerkStaffSignIn({
  returnTo,
  signInUrl,
  allowSignUp,
}: Readonly<{ returnTo: string; signInUrl: string; allowSignUp: boolean }>) {
  const { isLoaded, isSignedIn, getToken, sessionId } = useAuth();
  const { signOut } = useClerk();
  const [view, setView] = useState<"loading" | "setup" | "error">("loading");
  const [switchError, setSwitchError] = useState(false);
  const opening = useRef<Readonly<{
    sessionId: string;
    returnTo: string;
    promise: Promise<SignInResult>;
  }> | null>(null);

  const exchange = useCallback(
    async (signup?: StaffSignupInput): Promise<SignInResult> => {
      const token = await getToken();
      if (token === null) throw new Error("Clerk staff session is unavailable");
      const response = await fetch("/v1/staff/auth/clerk/session", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ return_to: returnTo, ...(signup === undefined ? {} : { signup }) }),
      });
      if (response.status === 409 && signup === undefined) {
        const body: unknown = await response.json();
        if (
          typeof body === "object" &&
          body !== null &&
          Reflect.get(body, "code") === "clinic_setup_required"
        )
          return { kind: "setup" };
      }
      const body: unknown = response.ok ? await response.json() : null;
      if (!isSchemaValue(StaffClerkSessionNavigationSchema, body))
        throw new Error("Staff workspace sign-in was rejected");
      const destination = new URL(body.workspace_path, window.location.origin);
      if (destination.origin !== window.location.origin || destination.pathname !== "/staff") {
        throw new Error("Invalid staff workspace navigation");
      }
      return { kind: "workspace", path: destination.pathname + destination.search };
    },
    [getToken, returnTo],
  );

  useEffect(() => {
    if (!isLoaded || !isSignedIn || !sessionId) return;
    if (opening.current?.sessionId !== sessionId || opening.current.returnTo !== returnTo)
      opening.current = { sessionId, returnTo, promise: exchange() };
    let active = true;
    void opening.current.promise
      .then((result) => {
        if (!active) return;
        if (result.kind === "workspace") window.location.assign(result.path);
        else setView("setup");
      })
      .catch(() => {
        if (active) setView("error");
      });
    return () => {
      active = false;
    };
  }, [exchange, isLoaded, isSignedIn, returnTo, sessionId]);

  return (
    <main className="staff-auth-shell">
      {isLoaded && !isSignedIn ? (
        <SignIn
          path="/sign-in"
          routing="path"
          withSignUp={allowSignUp}
          forceRedirectUrl={signInUrl}
          signUpForceRedirectUrl={signInUrl}
        />
      ) : (
        <section className="staff-auth-card">
          {view === "setup" ? (
            <>
              <h1>Create your clinic workspace</h1>
              <ClinicSignupForm
                apiOrigin=""
                completeSignup={async (details) => {
                  const result = await exchange(details);
                  if (result.kind !== "workspace")
                    throw new Error("Clinic registration is unavailable");
                  window.location.assign(result.path);
                }}
              />
            </>
          ) : view === "error" ? (
            <>
              <h1>Could not open your workspace</h1>
              <button
                className="primary-button"
                type="button"
                onClick={() => {
                  setSwitchError(false);
                  void signOut({ redirectUrl: signInUrl }).catch(() => setSwitchError(true));
                }}
              >
                Use another account
              </button>
              {switchError ? <p role="alert">The account switch failed. Try again.</p> : null}
            </>
          ) : (
            <p role="status">Opening your workspace…</p>
          )}
        </section>
      )}
    </main>
  );
}

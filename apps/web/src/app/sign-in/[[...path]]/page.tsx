import { ClerkProvider } from "@clerk/nextjs";
import { Suspense } from "react";

import { readOrganizationContext } from "../../../lib/staff-ui";
import { ClerkStaffSignIn } from "../ClerkStaffSignIn";

export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: Readonly<{
  searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}>) {
  const key = process.env["CLERK_PUBLISHABLE_KEY"];
  if (!key || !process.env["CLERK_SECRET_KEY"]) {
    return (
      <main className="staff-auth-shell">
        <section className="staff-auth-card">
          <h1>Sign-in is unavailable</h1>
          <p>
            <a href="/staff">Open Lead Agent</a>
          </p>
        </section>
      </main>
    );
  }
  const organization = readOrganizationContext((await searchParams)["organization"]);
  const search = organization === null ? "" : `?organization=${encodeURIComponent(organization)}`;
  return (
    <ClerkProvider publishableKey={key} signInUrl="/sign-in">
      <Suspense fallback={<p role="status">Opening sign-in…</p>}>
        <ClerkStaffSignIn
          returnTo={`/staff${search}`}
          signInUrl={`/sign-in${search}`}
          allowSignUp={process.env["CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"] !== "true"}
        />
      </Suspense>
    </ClerkProvider>
  );
}

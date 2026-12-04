import { ClerkProvider } from "@clerk/nextjs";
import { OrganizationIdSchema, isSchemaValue } from "@lead-agent/contracts";
import { Suspense } from "react";

import { isClerkStaffStepUpAvailable } from "../../../lib/staff-sign-in";
import { readOrganizationContext, readStaffAuthRecovery } from "../../../lib/staff-ui";
import { ClerkAppointmentStepUp } from "../ClerkAppointmentStepUp";
import { ClerkOwnerLink } from "../ClerkOwnerLink";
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
  const parameters = await searchParams;
  const organization = readOrganizationContext(parameters["organization"]);
  const linkOrganization =
    parameters["mode"] === "link" &&
    process.env["DEPLOYMENT_ENVIRONMENT"] === "staging" &&
    process.env["CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"] === "true" &&
    isSchemaValue(OrganizationIdSchema, organization) &&
    organization === process.env["CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID"]
      ? organization
      : null;
  const search = organization === null ? "" : `?organization=${encodeURIComponent(organization)}`;
  if (parameters["mode"] === "step-up") {
    return (
      <ClerkProvider publishableKey={key} signInUrl="/sign-in">
        {isClerkStaffStepUpAvailable(process.env) &&
        isSchemaValue(OrganizationIdSchema, organization) ? (
          <ClerkAppointmentStepUp organizationId={organization} />
        ) : (
          <main className="staff-auth-shell">
            <section className="staff-auth-card">
              <h1>Verification is unavailable</h1>
              <a href={`/staff${search}`}>Return to Lead Agent</a>
            </section>
          </main>
        )}
      </ClerkProvider>
    );
  }
  return (
    <ClerkProvider publishableKey={key} signInUrl="/sign-in">
      <Suspense fallback={<p role="status">Opening sign-in…</p>}>
        {linkOrganization === null ? (
          <ClerkStaffSignIn
            returnTo={`/staff${search}`}
            signInUrl={`/sign-in${search}`}
            allowSignUp={process.env["CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"] !== "true"}
          />
        ) : (
          <ClerkOwnerLink
            organizationId={linkOrganization}
            initialAuthRecovery={readStaffAuthRecovery(parameters["auth"])}
          />
        )}
      </Suspense>
    </ClerkProvider>
  );
}

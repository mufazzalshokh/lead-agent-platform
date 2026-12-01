export const isClerkDefaultStaffSignIn = (environment: NodeJS.ProcessEnv): boolean =>
  Boolean(
    environment["CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"] !== "true" &&
    environment["CLERK_PUBLISHABLE_KEY"] &&
    environment["CLERK_SECRET_KEY"],
  );

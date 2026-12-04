const hasClerkKeys = (environment: NodeJS.ProcessEnv): boolean =>
  Boolean(environment["CLERK_PUBLISHABLE_KEY"] && environment["CLERK_SECRET_KEY"]);

export const isClerkDefaultStaffSignIn = (environment: NodeJS.ProcessEnv): boolean =>
  environment["CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"] !== "true" && hasClerkKeys(environment);

export const isClerkStaffStepUpAvailable = (environment: NodeJS.ProcessEnv): boolean =>
  environment["DEPLOYMENT_ENVIRONMENT"] === "staging" &&
  environment["CLERK_SECRET_KEY"]?.startsWith("sk_test_") === true &&
  Boolean(environment["CLERK_PUBLISHABLE_KEY"]);

import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";

const publishableKey = process.env["CLERK_PUBLISHABLE_KEY"];
const clerk =
  publishableKey && process.env["CLERK_SECRET_KEY"] ? clerkMiddleware({ publishableKey }) : null;

export function proxy(request: NextRequest, event: NextFetchEvent) {
  return clerk === null ? NextResponse.next() : clerk(request, event);
}

export const config = { matcher: ["/sign-in/:path*"] };

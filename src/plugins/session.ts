import { Elysia } from "elysia";
import { auth } from "../lib/auth";
import { ApiError } from "../lib/errors";
import { prisma } from "../lib/prisma";

/** Signed-in user or null, for routes that are public but personalised (e.g. "locked" flags). */
export async function optionalUser(headers: Headers) {
  return (await auth.api.getSession({ headers }))?.user ?? null;
}

async function requireSession(headers: Headers) {
  const session = await auth.api.getSession({ headers });
  if (!session) throw new ApiError(401, "UNAUTHORIZED", "Sign in required");
  return session;
}

/**
 * Route options: `{ auth: true }` -> `user` + `session` in context (401), `{ admin: true }` -> also 403 unless ADMIN,
 * `{ marketer: true }` -> also `marketer` (403 NOT_MARKETER unless an admin made this account a marketer).
 */
export const sessionPlugin = new Elysia({ name: "session" }).macro({
  auth: {
    async resolve({ request }) {
      return requireSession(request.headers);
    },
  },
  admin: {
    async resolve({ request }) {
      const session = await requireSession(request.headers);
      if (session.user.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Admin only");
      return session;
    },
  },
  marketer: {
    async resolve({ request }) {
      const session = await requireSession(request.headers);
      const marketer = await prisma.marketer.findUnique({ where: { userId: session.user.id } });
      if (!marketer) throw new ApiError(403, "NOT_MARKETER", "Marketer accounts only");
      // The tier enum widened to a string: the published API types can't import Prisma enums.
      return { ...session, marketer: { ...marketer, tier: marketer.tier as string } };
    },
  },
});

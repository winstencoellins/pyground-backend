import { Elysia } from "elysia";
import { auth } from "../lib/auth";
import { ApiError } from "../lib/errors";
import { noteUser } from "../lib/log";
import { prisma } from "../lib/prisma";

/** Signed-in user or null, for routes that are public but personalised (e.g. "locked" flags). */
export async function optionalUser(request: Request) {
  const user = (await auth.api.getSession({ headers: request.headers }))?.user ?? null;
  if (user) noteUser(request, user.id);
  return user;
}

async function requireSession(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) throw new ApiError(401, "UNAUTHORIZED", "Sign in required");
  noteUser(request, session.user.id);
  return session;
}

/**
 * Route options: `{ auth: true }` -> `user` + `session` in context (401), `{ admin: true }` -> also 403 unless ADMIN,
 * `{ marketer: true }` -> also `marketer` (403 NOT_MARKETER unless an admin made this account a marketer).
 */
export const sessionPlugin = new Elysia({ name: "session" }).macro({
  auth: {
    async resolve({ request }) {
      return requireSession(request);
    },
  },
  admin: {
    async resolve({ request }) {
      const session = await requireSession(request);
      if (session.user.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Admin only");
      return session;
    },
  },
  marketer: {
    async resolve({ request }) {
      const session = await requireSession(request);
      const marketer = await prisma.marketer.findUnique({ where: { userId: session.user.id } });
      if (!marketer) throw new ApiError(403, "NOT_MARKETER", "Marketer accounts only");
      // The tier enum widened to a string: the published API types can't import Prisma enums.
      return { ...session, marketer: { ...marketer, tier: marketer.tier as string } };
    },
  },
});

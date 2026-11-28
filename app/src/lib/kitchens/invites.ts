import { and, eq, isNull, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { APIError } from "better-auth/api";
import * as schema from "../../../drizzle/schema";
import {
  authUser,
  db,
  invites,
  kitchens,
  members,
  type MemberRole,
} from "@/lib/db";
import { getOpenSignupLimit } from "./mode";
import {
  KITCHEN_SLUG_MAX_LENGTH,
  isValidKitchenSlug,
  slugFromName,
} from "./slug";

export type InviteDb = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Transaction-scoped advisory lock serializing open sign-up slot allocation. */
export const OPEN_SIGNUP_LOCK = 5_802_204;

const MAX_KITCHEN_NAME_LENGTH = 80;
const KITCHEN_SUFFIX = "'s Kitchen";

/**
 * Raised when a signed-in user has no kitchen membership and no pending
 * invite that admits them. Mapped by `kitchenProcedure` to `FORBIDDEN` with
 * `data.reason = "not-invited"`.
 */
export class NotInvitedError extends Error {
  readonly reason = "not-invited" as const;

  constructor(message = "Not invited") {
    super(message);
    this.name = "NotInvitedError";
  }
}

/** Trims surrounding whitespace and lowercases an email address for matching. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isNormalizedEmailValid(normalizedEmail: string): boolean {
  const atIndex = normalizedEmail.indexOf("@");
  return (
    normalizedEmail.length > 0 &&
    !/\s/.test(normalizedEmail) &&
    atIndex > 0 &&
    atIndex < normalizedEmail.length - 1 &&
    normalizedEmail.indexOf("@", atIndex + 1) === -1
  );
}

/**
 * Builds a display kitchen name (`1..80` chars) for a user claiming an open
 * sign-up slot.
 */
export function deriveOpenKitchenName(
  rawName: unknown,
  normalizedEmail: string,
): string {
  const nameFromProfile =
    typeof rawName === "string" ? rawName.replace(/\s+/g, " ").trim() : "";
  const localPart = (normalizedEmail.split("@")[0] ?? "")
    .replace(/[._+-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const base = nameFromProfile || localPart;
  if (!base) {
    return "New Kitchen";
  }
  if (/\bkitchen$/i.test(base)) {
    const trimmed = base.slice(0, MAX_KITCHEN_NAME_LENGTH).trim();
    return trimmed || "New Kitchen";
  }
  const stem = base
    .slice(0, MAX_KITCHEN_NAME_LENGTH - KITCHEN_SUFFIX.length)
    .trim();
  return stem ? `${stem}${KITCHEN_SUFFIX}` : "New Kitchen";
}

async function allocateUniqueKitchenSlug(
  kitchenName: string,
  normalizedEmail: string,
  tx: InviteDb,
): Promise<string> {
  let base =
    slugFromName(kitchenName) ||
    slugFromName(normalizedEmail.split("@")[0] ?? "") ||
    "kitchen";
  if (base === "home") {
    base = "home-kitchen";
  }

  const [existingKitchens, pendingSlugs] = await Promise.all([
    tx.select({ slug: kitchens.slug }).from(kitchens),
    tx
      .select({ slug: invites.newKitchenSlug })
      .from(invites)
      .where(and(isNull(invites.revokedAt), isNull(invites.acceptedAt))),
  ]);

  const taken = new Set<string>(["home"]);
  for (const row of existingKitchens) {
    taken.add(row.slug);
  }
  for (const row of pendingSlugs) {
    if (row.slug) {
      taken.add(row.slug);
    }
  }

  if (!taken.has(base) && isValidKitchenSlug(base)) {
    return base;
  }

  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const stem =
      base.slice(0, KITCHEN_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/, "") ||
      "kitchen";
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate) && isValidKitchenSlug(candidate)) {
      return candidate;
    }
  }
}

async function hasPendingInvite(
  normalizedEmail: string,
  database: InviteDb,
): Promise<boolean> {
  if (!isNormalizedEmailValid(normalizedEmail)) {
    return false;
  }
  const [pending] = await database
    .select({ id: invites.id })
    .from(invites)
    .where(
      and(
        eq(invites.email, normalizedEmail),
        isNull(invites.revokedAt),
        isNull(invites.acceptedAt),
      ),
    )
    .limit(1);
  return pending !== undefined;
}

/**
 * Builds the `databaseHooks.user.create.before` gate bound to a specific
 * Drizzle instance. Refuses unverified emails, honors pending whitelisted
 * invites at all times, and otherwise admits up to `SOUS_OPEN_SIGNUP_LIMIT`
 * first-time sign-ups under `OPEN_SIGNUP_LOCK`.
 */
export function createBeforeCreateUser(
  database: InviteDb,
  env?: Record<string, string | undefined>,
) {
  return async function checkUserInvite(user: {
    email?: unknown;
    emailVerified?: unknown;
    name?: unknown;
  }): Promise<void> {
    if (user.emailVerified !== true) {
      throw new APIError("FORBIDDEN", {
        code: "email_not_verified",
        message: "Email address is not verified",
      });
    }
    const rawEmail = typeof user.email === "string" ? user.email : "";
    const normalizedEmail = normalizeEmail(rawEmail);
    const invited = await hasPendingInvite(normalizedEmail, database);
    if (invited) {
      return;
    }

    const openLimit = getOpenSignupLimit(env ?? process.env);
    if (openLimit <= 0 || !isNormalizedEmailValid(normalizedEmail)) {
      throw new APIError("FORBIDDEN", {
        code: "not_invited",
        message: "Not invited",
      });
    }

    await database.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${OPEN_SIGNUP_LOCK})`);

      const priorInvites = await tx
        .select({
          id: invites.id,
          revokedAt: invites.revokedAt,
          acceptedAt: invites.acceptedAt,
        })
        .from(invites)
        .where(eq(invites.email, normalizedEmail));

      if (
        priorInvites.some(
          (row) => row.revokedAt === null && row.acceptedAt === null,
        )
      ) {
        return;
      }

      // Previously revoked or accepted-orphan emails cannot claim an open slot
      // without an explicit operator invite.
      if (priorInvites.length > 0) {
        throw new APIError("FORBIDDEN", {
          code: "not_invited",
          message: "Not invited",
        });
      }

      const [existingUser] = await tx
        .select({ id: authUser.id })
        .from(authUser)
        .where(sql`lower(btrim(${authUser.email})) = ${normalizedEmail}`)
        .limit(1);

      if (existingUser) {
        throw new APIError("FORBIDDEN", {
          code: "not_invited",
          message: "Not invited",
        });
      }

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(invites)
        .where(and(eq(invites.source, "open"), isNull(invites.revokedAt)));

      if ((countRow?.count ?? 0) >= openLimit) {
        throw new APIError("FORBIDDEN", {
          code: "signup_limit_reached",
          message: "Open sign-ups are full",
        });
      }

      const kitchenName = deriveOpenKitchenName(user.name, normalizedEmail);
      const kitchenSlug = await allocateUniqueKitchenSlug(
        kitchenName,
        normalizedEmail,
        tx,
      );

      await tx.insert(invites).values({
        email: normalizedEmail,
        kitchenId: null,
        newKitchenName: kitchenName,
        newKitchenSlug: kitchenSlug,
        role: "owner",
        source: "open",
      });
    });
  };
}

/**
 * Default `databaseHooks.user.create.before` hook using the app's `db`.
 * Refuses unverified emails and enforces invites / `SOUS_OPEN_SIGNUP_LIMIT`.
 */
export async function beforeCreateUser(user: {
  email?: unknown;
  emailVerified?: unknown;
  name?: unknown;
}): Promise<void> {
  return createBeforeCreateUser(db)(user);
}

/**
 * Builds the `databaseHooks.session.create.before` gate bound to a specific
 * Drizzle instance. Refuses a new session for any user who has neither a
 * verified email and a member row nor a pending invite.
 */
export function createBeforeCreateSession(database: InviteDb) {
  return async function checkSessionAccess(session: {
    userId?: unknown;
  }): Promise<void> {
    const userId = typeof session.userId === "string" ? session.userId : "";
    if (!userId) {
      throw new APIError("FORBIDDEN", {
        code: "not_invited",
        message: "Not invited",
      });
    }

    const [user] = await database
      .select({
        id: authUser.id,
        email: authUser.email,
        emailVerified: authUser.emailVerified,
      })
      .from(authUser)
      .where(eq(authUser.id, userId))
      .limit(1);

    if (!user) {
      throw new APIError("FORBIDDEN", {
        code: "not_invited",
        message: "Not invited",
      });
    }
    if (!user.emailVerified) {
      throw new APIError("FORBIDDEN", {
        code: "email_not_verified",
        message: "Email address is not verified",
      });
    }

    const [existingMember] = await database
      .select({ id: members.id })
      .from(members)
      .where(eq(members.userId, userId))
      .limit(1);

    if (existingMember) {
      return;
    }

    const normalizedEmail = normalizeEmail(user.email);
    const invited = await hasPendingInvite(normalizedEmail, database);
    if (!invited) {
      throw new APIError("FORBIDDEN", {
        code: "not_invited",
        message: "Not invited",
      });
    }
  };
}

/**
 * Default `databaseHooks.session.create.before` hook using the app's `db`.
 */
export async function beforeCreateSession(session: {
  userId?: unknown;
}): Promise<void> {
  return createBeforeCreateSession(db)(session);
}

export interface AcceptedMembership {
  kitchen: { id: string; slug: string };
  member: { id: string; role: MemberRole };
}

/**
 * Accepts a pending invite for a signed-in user in one transaction.
 *
 * Locks the live invite (`revoked_at IS NULL`, deliberately without
 * `accepted_at IS NULL` in the WHERE so concurrent requests waiting on the
 * lock still see the row under READ COMMITTED and observe the member created
 * by the winning transaction). Returns `null` when the user has neither an
 * existing member row nor a pending invite. Any database error while creating
 * the kitchen or member is logged with the invite id and rethrown.
 */
export async function acceptInvite(
  userId: string,
  email: string,
  database: InviteDb = db,
): Promise<AcceptedMembership | null> {
  const normalizedEmail = normalizeEmail(email);

  return database.transaction(async (tx) => {
    // Lock the person's live invite WITHOUT `accepted_at IS NULL` in the WHERE
    // so concurrent first requests serialize on the row under READ COMMITTED.
    const [liveInvite] = await tx
      .select({
        id: invites.id,
        email: invites.email,
        kitchenId: invites.kitchenId,
        newKitchenName: invites.newKitchenName,
        newKitchenSlug: invites.newKitchenSlug,
        role: invites.role,
        acceptedAt: invites.acceptedAt,
        acceptedUserId: invites.acceptedUserId,
      })
      .from(invites)
      .where(and(eq(invites.email, normalizedEmail), isNull(invites.revokedAt)))
      .for("update");

    // Check membership under the lock: another concurrent request may have
    // accepted the invite and inserted the member row while we waited.
    const [existingMember] = await tx
      .select({
        memberId: members.id,
        role: members.role,
        kitchenId: kitchens.id,
        kitchenSlug: kitchens.slug,
      })
      .from(members)
      .innerJoin(kitchens, eq(members.kitchenId, kitchens.id))
      .where(eq(members.userId, userId))
      .limit(1);

    if (existingMember) {
      return {
        kitchen: {
          id: existingMember.kitchenId,
          slug: existingMember.kitchenSlug,
        },
        member: {
          id: existingMember.memberId,
          role: existingMember.role,
        },
      };
    }

    if (!liveInvite || liveInvite.acceptedAt !== null) {
      return null;
    }

    try {
      let targetKitchen: { id: string; slug: string };

      if (liveInvite.kitchenId !== null) {
        const [existingKitchen] = await tx
          .select({ id: kitchens.id, slug: kitchens.slug })
          .from(kitchens)
          .where(eq(kitchens.id, liveInvite.kitchenId))
          .limit(1);
        if (!existingKitchen) {
          throw new Error(
            `Invited kitchen ${liveInvite.kitchenId} no longer exists`,
          );
        }
        targetKitchen = existingKitchen;
      } else {
        if (!liveInvite.newKitchenName || !liveInvite.newKitchenSlug) {
          throw new Error(
            "New-kitchen invite is missing new_kitchen_name or new_kitchen_slug",
          );
        }
        const [createdKitchen] = await tx
          .insert(kitchens)
          .values({
            slug: liveInvite.newKitchenSlug,
            name: liveInvite.newKitchenName,
          })
          .returning({ id: kitchens.id, slug: kitchens.slug });
        if (!createdKitchen) {
          throw new Error("Failed to insert kitchen for invite");
        }
        targetKitchen = createdKitchen;
      }

      const [createdMember] = await tx
        .insert(members)
        .values({
          kitchenId: targetKitchen.id,
          userId,
          role: liveInvite.role,
        })
        .returning({ id: members.id, role: members.role });

      if (!createdMember) {
        throw new Error("Failed to insert member for invite");
      }

      await tx
        .update(invites)
        .set({
          acceptedAt: sql`now()`,
          acceptedUserId: userId,
        })
        .where(eq(invites.id, liveInvite.id));

      return {
        kitchen: targetKitchen,
        member: {
          id: createdMember.id,
          role: createdMember.role,
        },
      };
    } catch (err) {
      console.error("[invites] acceptInvite failed", {
        inviteId: liveInvite.id,
        error: err,
      });
      throw err;
    }
  });
}

import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { authUser, db, kitchenCookLog, members } from "@/lib/db";
import { connected } from "@/lib/hooks/connected";
import {
  COOK_LOG_TIME_ZONE,
  cookLogTimestamp,
  normalizeRecipeName,
} from "@/lib/hooks/cook-log";
import { cookLogLockKey } from "@/lib/hooks/db-cook-log";
import { isFoodInventoryHeading } from "@/lib/hooks/pantry";
import { hook } from "@/lib/hooks/registry";
import type {
  PantryAddition,
  PantryUpdateAction,
  ShoppingListAddition,
} from "@/lib/hooks/types";
import {
  CookLogEntryNotFound,
  updateCookLogEntry,
} from "@/lib/kitchen-cook-log";

export interface AgentMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type AgentToolError = {
  ok: false;
  payload: Record<string, unknown>;
};

export type AgentToolResult =
  | { ok: true; payload: Record<string, unknown> }
  | AgentToolError;

const NOTE_LIMIT = 500;
const IDEA_LIMIT = 500;
const TITLE_LIMIT = 200;
const LINE_LIMIT = 200;
const SECTION_LIMIT = 100;
const MAX_LIST_ITEMS = 50;
const MAX_UNRATED_COOKS_LIMIT = 100;
const MAX_UNRATED_DAYS = 14;
const DEFAULT_UNRATED_DAYS = 1;
const MAX_FUTURE_MS = 5 * 60 * 1000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A date alone: that day in the kitchen. */
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A date and time, with `Z` or an offset, or none (read in the kitchen's zone). */
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;
/** The earliest year `log_cook` takes. */
const MIN_COOKED_YEAR = 2000;
const LEADING_BULLET_RE = /^[•◦▪‣·*-]\s*/;
/** Any character that would start a new line where ideas are read line by line. */
const LINE_BREAK_RE = /[\n\r\v\f\u0085\u2028\u2029]/;

export const AGENT_MCP_TOOLS: readonly AgentMcpToolDefinition[] = [
  {
    name: "list_unrated_cooks",
    description:
      "List recent unrated cook log entries for this kitchen, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "integer",
          minimum: 0,
          maximum: MAX_UNRATED_DAYS,
          description:
            "Kitchen days before today to include (0 for today only, default 1, up to 14).",
        },
      },
    },
  },
  {
    name: "rate_cook",
    description:
      "Set or update the 1 to 5 rating on a cook log entry for this kitchen, optionally appending a note on a new line.",
    inputSchema: {
      type: "object",
      properties: {
        entryId: {
          type: "string",
          description: "UUID of the cook log entry to rate.",
        },
        rating: {
          type: "integer",
          minimum: 1,
          maximum: 5,
          description: "Rating from 1 to 5.",
        },
        note: {
          type: "string",
          description:
            "Optional note to append on a new line (combined note at most 500 characters).",
        },
      },
      required: ["entryId", "rating"],
    },
  },
  {
    name: "add_cook_note",
    description:
      "Append a note to a cook log entry for this kitchen on a new line without changing its rating.",
    inputSchema: {
      type: "object",
      properties: {
        entryId: {
          type: "string",
          description: "UUID of the cook log entry.",
        },
        note: {
          type: "string",
          description:
            "Note to append on a new line (combined note at most 500 characters).",
        },
      },
      required: ["entryId", "note"],
    },
  },
  {
    name: "log_cook",
    description:
      "Log a cook made without the tablet into this kitchen's cook log.",
    inputSchema: {
      type: "object",
      properties: {
        recipeTitle: {
          type: "string",
          description: "Recipe title (1 to 200 characters).",
        },
        rating: {
          type: "integer",
          minimum: 1,
          maximum: 5,
          description: "Optional rating from 1 to 5.",
        },
        note: {
          type: "string",
          description: "Optional note (1 to 500 characters).",
        },
        cookedAt: {
          type: "string",
          description:
            "Optional: when the dish was cooked (defaults to now). A date alone (YYYY-MM-DD) means that day in the kitchen; an ISO 8601 date-time with Z or an offset is that instant, and one without is read in the kitchen's time zone. Year 2000 or later; at most 5 minutes in the future.",
        },
      },
      required: ["recipeTitle"],
    },
  },
  {
    name: "read_pantry",
    description:
      "Read this kitchen's pantry sections and lines in order, marking which sections hold food.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "add_pantry_items",
    description:
      "Add lines to this kitchen's food pantry sections, skipping lines already present in a food section or repeated in the same call.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_LIST_ITEMS,
          description: "1 to 50 pantry items to add.",
          items: {
            type: "object",
            properties: {
              text: {
                type: "string",
                description: "Pantry line to add (1 to 200 characters).",
              },
              section: {
                type: "string",
                description:
                  "Optional suggested food section name (1 to 100 characters).",
              },
            },
            required: ["text"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "change_pantry_items",
    description:
      "Replace or remove existing lines in this kitchen's food pantry sections.",
    inputSchema: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_LIST_ITEMS,
          description: "1 to 50 line replacements or removals.",
          items: {
            type: "object",
            properties: {
              line: {
                type: "string",
                description:
                  "Existing food-section line to match, ignoring case and surrounding space (1 to 200 characters).",
              },
              newText: {
                type: "string",
                description:
                  "Replacement line text (1 to 200 characters). Omit to remove the line.",
              },
              section: {
                type: "string",
                description:
                  "Optional food section hint when the same line appears in multiple sections (1 to 100 characters).",
              },
            },
            required: ["line"],
          },
        },
      },
      required: ["changes"],
    },
  },
  {
    name: "read_shopping_list",
    description: "Read this kitchen's shopping list items in order.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "add_shopping_items",
    description:
      "Add items to this kitchen's shopping list, skipping items already on the list.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_LIST_ITEMS,
          description: "1 to 50 shopping list items to add.",
          items: {
            type: "object",
            properties: {
              item: {
                type: "string",
                description:
                  "Item name and optional quantity (1 to 200 characters after stripping any leading bullet).",
              },
              forRecipe: {
                type: ["string", "null"],
                description:
                  "Optional recipe or occasion the item is for (up to 200 characters, or null).",
              },
            },
            required: ["item"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "remove_shopping_item",
    description: "Remove a matching item from this kitchen's shopping list.",
    inputSchema: {
      type: "object",
      properties: {
        item: {
          type: "string",
          description:
            "Item text or base name to match and remove (1 to 200 characters).",
        },
      },
      required: ["item"],
    },
  },
  {
    name: "clear_shopping_list",
    description: "Empty this kitchen's shopping list when confirm is true.",
    inputSchema: {
      type: "object",
      properties: {
        confirm: {
          type: "boolean",
          description: "Must be true to clear the shopping list.",
        },
      },
      required: ["confirm"],
    },
  },
  {
    name: "read_ideas",
    description: "Read this kitchen's saved recipe ideas in order.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "add_idea",
    description:
      "Add a recipe idea to this kitchen's saved ideas list if not already saved.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Recipe idea text to save (1 to 500 characters).",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "remove_idea",
    description:
      "Remove the first matching recipe idea from this kitchen's saved ideas list.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "Saved idea text to match, ignoring case and surrounding space (1 to 500 characters).",
        },
      },
      required: ["text"],
    },
  },
];

interface CookEntryShape {
  id: string;
  recipeTitle: string;
  cookedDay: string;
  timestampText: string;
  rating: number | null;
  notes: string;
  heldBack: boolean;
}

function codePointLength(text: string): number {
  return [...text].length;
}

function toolSuccess(payload: Record<string, unknown>): AgentToolResult {
  return { ok: true, payload };
}

function toolError(
  error: string,
  message: string,
  extra?: Record<string, unknown>,
): AgentToolError {
  return {
    ok: false,
    payload: { error, message, ...extra },
  };
}

function parseUuidArg(value: unknown, name: string): string | AgentToolError {
  if (typeof value !== "string") {
    return toolError("invalid_arguments", `${name} must be a UUID string.`);
  }
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed)) {
    return toolError("invalid_arguments", `${name} must be a valid UUID.`);
  }
  return trimmed;
}

function parseRatingArg(value: unknown): number | AgentToolError {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 5
  ) {
    return toolError(
      "invalid_arguments",
      "rating must be an integer from 1 to 5.",
    );
  }
  return value;
}

function parseNonBlankStringArg(
  value: unknown,
  name: string,
  maxLength?: number,
): string | AgentToolError {
  if (typeof value !== "string") {
    return toolError("invalid_arguments", `${name} must be a string.`);
  }
  const trimmed = value.trim();
  const len = codePointLength(trimmed);
  if (len === 0) {
    return toolError("invalid_arguments", `${name} cannot be blank.`);
  }
  if (maxLength !== undefined && len > maxLength) {
    return toolError(
      "invalid_arguments",
      `${name} must be at most ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObjectListArg(
  value: unknown,
  name: string,
): Record<string, unknown>[] | AgentToolError {
  if (!Array.isArray(value)) {
    return toolError("invalid_arguments", `${name} must be an array.`);
  }
  if (value.length < 1 || value.length > MAX_LIST_ITEMS) {
    return toolError(
      "invalid_arguments",
      `${name} must contain between 1 and ${MAX_LIST_ITEMS} items.`,
    );
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isPlainObject(value[i])) {
      return toolError(
        "invalid_arguments",
        `${name}[${i}] must be an object.`,
      );
    }
  }
  return value as Record<string, unknown>[];
}

function isErrorResult(value: unknown): value is AgentToolError {
  return (
    typeof value === "object" &&
    value !== null &&
    "ok" in value &&
    (value as { ok: unknown }).ok === false
  );
}

function kitchenDayDaysAgo(days: number, now: Date = new Date()): string {
  const today = cookLogTimestamp(now).slice(0, 10);
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(y, m - 1, d - days));
  return shifted.toISOString().slice(0, 10);
}

function formatCookEntry(row: CookEntryShape): CookEntryShape {
  return {
    id: row.id,
    recipeTitle: row.recipeTitle,
    cookedDay: row.cookedDay,
    timestampText: row.timestampText,
    rating: row.rating,
    notes: row.notes,
    heldBack: row.heldBack,
  };
}

function joinCookNote(existingNotes: string, addedNote: string): string {
  const existing = existingNotes.trim();
  return existing.length === 0 ? addedNote : `${existing}\n${addedNote}`;
}

/** Whether the date exists, so it would not roll over (Feb 31 is not Mar 3). */
function isCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1]!;
}

/** How far `timeZone`'s wall clock is ahead of UTC at the instant `ms`. */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return wall - (ms - (((ms % 1000) + 1000) % 1000));
}

/**
 * The instant a wall-clock time in `timeZone` names. A time the clocks skip
 * (spring forward) lands an hour off; a time they repeat takes one of the two.
 */
function zonedWallTimeToDate(
  wallAsUtcMs: number,
  timeZone: string,
): Date {
  const firstOffset = zoneOffsetMs(wallAsUtcMs, timeZone);
  const guess = wallAsUtcMs - firstOffset;
  const secondOffset = zoneOffsetMs(guess, timeZone);
  return new Date(
    secondOffset === firstOffset ? guess : wallAsUtcMs - secondOffset,
  );
}

/**
 * `log_cook`'s `cookedAt`, read in the kitchen's day: a date alone is that
 * kitchen day (now if it is today, otherwise the kitchen's noon); a date-time
 * with `Z` or an offset is that instant; one without is read on the kitchen's
 * wall clock. A date or time that would roll over, a year before 2000 and a
 * time more than five minutes ahead are refused.
 */
function parseCookedAtArg(value: unknown, now: Date): Date | AgentToolError {
  const notADate = () =>
    toolError(
      "invalid_arguments",
      "cookedAt must be a date (YYYY-MM-DD) or an ISO 8601 date-time.",
    );
  if (typeof value !== "string") return notADate();
  const text = value.trim();

  const dateOnly = DATE_ONLY_RE.exec(text);
  const dateTime = dateOnly ? null : DATE_TIME_RE.exec(text);
  const match = dateOnly ?? dateTime;
  if (!match) return notADate();

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isCalendarDate(year, month, day)) {
    return toolError(
      "invalid_arguments",
      "cookedAt must be a real calendar date.",
    );
  }
  if (year < MIN_COOKED_YEAR) {
    return toolError(
      "invalid_arguments",
      `cookedAt must be in ${MIN_COOKED_YEAR} or later.`,
    );
  }

  if (dateOnly) {
    const kitchenDay = text;
    const today = cookLogTimestamp(now).slice(0, 10);
    if (kitchenDay === today) return now;
    if (kitchenDay > today) {
      return toolError(
        "invalid_arguments",
        "cookedAt cannot be a day after today in the kitchen.",
      );
    }
    return zonedWallTimeToDate(
      Date.UTC(year, month - 1, day, 12, 0, 0),
      COOK_LOG_TIME_ZONE,
    );
  }

  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const millis =
    match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0").slice(0, 3));
  if (hour > 23 || minute > 59 || second > 59) {
    return toolError("invalid_arguments", "cookedAt must be a real time of day.");
  }
  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, millis);

  let cookedAt: Date;
  const zone = match[8];
  if (zone === undefined) {
    cookedAt = zonedWallTimeToDate(wallAsUtcMs, COOK_LOG_TIME_ZONE);
  } else if (zone.toUpperCase() === "Z") {
    cookedAt = new Date(wallAsUtcMs);
  } else {
    const digits = zone.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMinutes > 59) {
      return toolError(
        "invalid_arguments",
        "cookedAt has an offset that is not a real one.",
      );
    }
    const sign = zone.startsWith("-") ? -1 : 1;
    cookedAt = new Date(
      wallAsUtcMs - sign * (offsetHours * 60 + offsetMinutes) * 60 * 1000,
    );
  }

  if (cookedAt.getTime() > now.getTime() + MAX_FUTURE_MS) {
    return toolError(
      "invalid_arguments",
      "cookedAt cannot be more than 5 minutes in the future.",
    );
  }
  return cookedAt;
}

export async function listUnratedCooks(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  let days = DEFAULT_UNRATED_DAYS;
  if (args.days !== undefined) {
    if (
      typeof args.days !== "number" ||
      !Number.isInteger(args.days) ||
      args.days < 0 ||
      args.days > MAX_UNRATED_DAYS
    ) {
      return toolError(
        "invalid_arguments",
        `days must be an integer from 0 to ${MAX_UNRATED_DAYS}.`,
      );
    }
    days = args.days;
  }

  const cutoffDay = kitchenDayDaysAgo(days);
  const rows = await db
    .select({
      id: kitchenCookLog.id,
      queueId: kitchenCookLog.queueId,
      recipeTitle: kitchenCookLog.recipeTitle,
      cookedDay: kitchenCookLog.cookedDay,
      timestampText: kitchenCookLog.timestampText,
      cookedAt: kitchenCookLog.cookedAt,
      cookedByName: authUser.name,
      notes: kitchenCookLog.notes,
    })
    .from(kitchenCookLog)
    .leftJoin(members, eq(kitchenCookLog.cookedByMemberId, members.id))
    .leftJoin(authUser, eq(members.userId, authUser.id))
    .where(
      and(
        eq(kitchenCookLog.kitchenId, kitchenId),
        isNull(kitchenCookLog.rating),
        gte(kitchenCookLog.cookedDay, cutoffDay),
      ),
    )
    .orderBy(desc(kitchenCookLog.cookedAt), desc(kitchenCookLog.position))
    .limit(MAX_UNRATED_COOKS_LIMIT);

  return toolSuccess({
    cooks: rows.map((row) => ({
      id: row.id,
      queueId: row.queueId,
      recipeTitle: row.recipeTitle,
      cookedDay: row.cookedDay,
      timestampText: row.timestampText,
      cookedAt: row.cookedAt.toISOString(),
      cookedByName: row.cookedByName ?? null,
      notes: row.notes,
    })),
  });
}

export async function rateCookByEntryId(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const entryId = parseUuidArg(args.entryId, "entryId");
  if (isErrorResult(entryId)) return entryId;

  const rating = parseRatingArg(args.rating);
  if (isErrorResult(rating)) return rating;

  let addedNote: string | undefined;
  if (args.note !== undefined) {
    const parsedNote = parseNonBlankStringArg(args.note, "note");
    if (isErrorResult(parsedNote)) return parsedNote;
    addedNote = parsedNote;
  }

  const [existing] = await db
    .select({
      id: kitchenCookLog.id,
      rating: kitchenCookLog.rating,
      notes: kitchenCookLog.notes,
    })
    .from(kitchenCookLog)
    .where(
      and(
        eq(kitchenCookLog.kitchenId, kitchenId),
        eq(kitchenCookLog.id, entryId),
      ),
    )
    .limit(1);

  if (!existing) {
    return toolError("not_found", "Cook log entry not found.");
  }

  let nextNotes: string | undefined;
  if (addedNote !== undefined) {
    nextNotes = joinCookNote(existing.notes, addedNote);
    if (codePointLength(nextNotes) > NOTE_LIMIT) {
      return toolError(
        "note_too_long",
        `Combined note would exceed ${NOTE_LIMIT} characters.`,
      );
    }
  }

  try {
    const updated = await updateCookLogEntry(kitchenId, {
      id: entryId,
      rating,
      ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
    });
    return toolSuccess({
      entry: formatCookEntry(updated),
      previousRating: existing.rating,
    });
  } catch (err) {
    if (err instanceof CookLogEntryNotFound) {
      return toolError("not_found", "Cook log entry not found.");
    }
    throw err;
  }
}

export async function addCookNoteByEntryId(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const entryId = parseUuidArg(args.entryId, "entryId");
  if (isErrorResult(entryId)) return entryId;

  const addedNote = parseNonBlankStringArg(args.note, "note");
  if (isErrorResult(addedNote)) return addedNote;

  const [existing] = await db
    .select({
      id: kitchenCookLog.id,
      notes: kitchenCookLog.notes,
    })
    .from(kitchenCookLog)
    .where(
      and(
        eq(kitchenCookLog.kitchenId, kitchenId),
        eq(kitchenCookLog.id, entryId),
      ),
    )
    .limit(1);

  if (!existing) {
    return toolError("not_found", "Cook log entry not found.");
  }

  const nextNotes = joinCookNote(existing.notes, addedNote);
  if (codePointLength(nextNotes) > NOTE_LIMIT) {
    return toolError(
      "note_too_long",
      `Combined note would exceed ${NOTE_LIMIT} characters.`,
    );
  }

  try {
    const updated = await updateCookLogEntry(kitchenId, {
      id: entryId,
      notes: nextNotes,
    });
    return toolSuccess({
      entry: formatCookEntry(updated),
    });
  } catch (err) {
    if (err instanceof CookLogEntryNotFound) {
      return toolError("not_found", "Cook log entry not found.");
    }
    throw err;
  }
}

export async function logCookFromAgent(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const recipeTitle = parseNonBlankStringArg(
    args.recipeTitle,
    "recipeTitle",
    TITLE_LIMIT,
  );
  if (isErrorResult(recipeTitle)) return recipeTitle;

  let rating: number | null = null;
  if (args.rating !== undefined) {
    const parsedRating = parseRatingArg(args.rating);
    if (isErrorResult(parsedRating)) return parsedRating;
    rating = parsedRating;
  }

  let note: string | undefined;
  if (args.note !== undefined) {
    const parsedNote = parseNonBlankStringArg(args.note, "note", NOTE_LIMIT);
    if (isErrorResult(parsedNote)) return parsedNote;
    note = parsedNote;
  }

  const now = new Date();
  let cookedAt = now;
  if (args.cookedAt !== undefined) {
    const parsedAt = parseCookedAtArg(args.cookedAt, now);
    if (isErrorResult(parsedAt)) return parsedAt;
    cookedAt = parsedAt;
  }

  const timestampText = cookLogTimestamp(cookedAt);
  const cookedDay = timestampText.slice(0, 10);
  const normalizedTitle = normalizeRecipeName(recipeTitle);
  const heldBack = rating !== null && rating <= 3;

  const outcome = await db.transaction(async (tx) => {
    // The tablet's cook-log lock (`db-cook-log.ts`), so this same-day check and
    // insert wait for a tablet Done of the same dish, and it for them.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${cookLogLockKey(kitchenId)}))`,
    );

    const sameDayRows = await tx
      .select({
        id: kitchenCookLog.id,
        recipeTitle: kitchenCookLog.recipeTitle,
      })
      .from(kitchenCookLog)
      .where(
        and(
          eq(kitchenCookLog.kitchenId, kitchenId),
          eq(kitchenCookLog.cookedDay, cookedDay),
        ),
      )
      .orderBy(desc(kitchenCookLog.cookedAt), desc(kitchenCookLog.position));

    const duplicate = sameDayRows.find(
      (row) => normalizeRecipeName(row.recipeTitle) === normalizedTitle,
    );
    if (duplicate) {
      return { alreadyLogged: true as const, entryId: duplicate.id };
    }

    const [inserted] = await tx
      .insert(kitchenCookLog)
      .values({
        kitchenId,
        queueId: null,
        cookedByMemberId: null,
        recipeTitle,
        timestampText,
        cookedDay,
        cookedAt,
        rating,
        notes: note ?? "",
        notePrivate: false,
        noteUpdatedAt: note !== undefined ? now : null,
        heldBack,
        visibilityChosen: false,
      })
      .returning({
        id: kitchenCookLog.id,
        recipeTitle: kitchenCookLog.recipeTitle,
        cookedDay: kitchenCookLog.cookedDay,
        timestampText: kitchenCookLog.timestampText,
        rating: kitchenCookLog.rating,
        notes: kitchenCookLog.notes,
        heldBack: kitchenCookLog.heldBack,
      });

    if (!inserted) {
      throw new Error("Failed to insert cook log entry");
    }

    return { alreadyLogged: false as const, entry: inserted };
  });

  if (outcome.alreadyLogged) {
    return toolError(
      "already_logged",
      "This dish is already in the cook log for that day. Rate that entry instead.",
      { entryId: outcome.entryId },
    );
  }

  return toolSuccess({
    entry: formatCookEntry(outcome.entry),
  });
}

export async function readPantryForKitchen(
  kitchenId: string,
): Promise<AgentToolResult> {
  if (!connected.pantry) {
    return toolError("not_connected", "The pantry hook is not connected.");
  }
  const sections = await hook("pantry", kitchenId).readSections();
  return toolSuccess({
    sections: sections.map((section) => ({
      heading: section.rawHeading,
      food: isFoodInventoryHeading(section.rawHeading),
      items: section.items,
    })),
  });
}

export async function addPantryItemsForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const rawItems = parseObjectListArg(args.items, "items");
  if (isErrorResult(rawItems)) return rawItems;

  const parsedItems: PantryAddition[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i]!;
    const text = parseNonBlankStringArg(
      entry.text,
      `items[${i}].text`,
      LINE_LIMIT,
    );
    if (isErrorResult(text)) return text;

    let section: string | undefined;
    if (entry.section !== undefined) {
      const parsedSection = parseNonBlankStringArg(
        entry.section,
        `items[${i}].section`,
        SECTION_LIMIT,
      );
      if (isErrorResult(parsedSection)) return parsedSection;
      section = parsedSection;
    }

    parsedItems.push(section !== undefined ? { text, section } : { text });
  }

  if (!connected.pantry) {
    return toolError("not_connected", "The pantry hook is not connected.");
  }

  const pantry = hook("pantry", kitchenId);
  const sections = await pantry.readSections();
  const seen = new Set<string>();
  for (const section of sections) {
    if (!isFoodInventoryHeading(section.rawHeading)) continue;
    for (const line of section.items) {
      const norm = line.trim().toLowerCase();
      if (norm.length > 0) seen.add(norm);
    }
  }

  const toAdd: PantryAddition[] = [];
  const skipped: string[] = [];
  for (const item of parsedItems) {
    const key = item.text.toLowerCase();
    if (seen.has(key)) {
      skipped.push(item.text);
      continue;
    }
    seen.add(key);
    toAdd.push(item);
  }

  if (toAdd.length === 0) {
    return toolSuccess({ added: 0, skipped });
  }

  const { added } = await pantry.addItems(toAdd);
  return toolSuccess({ added, skipped });
}

interface ParsedPantryChange {
  line: string;
  newText?: string;
  section?: string;
}

export async function changePantryItemsForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const rawChanges = parseObjectListArg(args.changes, "changes");
  if (isErrorResult(rawChanges)) return rawChanges;

  const parsedChanges: ParsedPantryChange[] = [];
  for (let i = 0; i < rawChanges.length; i += 1) {
    const entry = rawChanges[i]!;
    const line = parseNonBlankStringArg(
      entry.line,
      `changes[${i}].line`,
      LINE_LIMIT,
    );
    if (isErrorResult(line)) return line;

    let newText: string | undefined;
    if (entry.newText !== undefined) {
      const parsedNewText = parseNonBlankStringArg(
        entry.newText,
        `changes[${i}].newText`,
        LINE_LIMIT,
      );
      if (isErrorResult(parsedNewText)) return parsedNewText;
      newText = parsedNewText;
    }

    let section: string | undefined;
    if (entry.section !== undefined) {
      const parsedSection = parseNonBlankStringArg(
        entry.section,
        `changes[${i}].section`,
        SECTION_LIMIT,
      );
      if (isErrorResult(parsedSection)) return parsedSection;
      section = parsedSection;
    }

    parsedChanges.push({
      line,
      ...(newText !== undefined ? { newText } : {}),
      ...(section !== undefined ? { section } : {}),
    });
  }

  if (!connected.pantry) {
    return toolError("not_connected", "The pantry hook is not connected.");
  }

  const pantry = hook("pantry", kitchenId);
  const sections = await pantry.readSections();
  const candidates: Array<{
    index: number;
    sectionHeading: string;
    normalized: string;
  }> = [];

  let candidateIndex = 0;
  for (const section of sections) {
    if (!isFoodInventoryHeading(section.rawHeading)) continue;
    const sectionHeading = section.rawHeading.trim().toLowerCase();
    for (const item of section.items) {
      const normalized = item.trim().toLowerCase();
      if (normalized.length === 0) continue;
      candidates.push({
        index: candidateIndex,
        sectionHeading,
        normalized,
      });
      candidateIndex += 1;
    }
  }

  const taken = new Set<number>();
  const actions: PantryUpdateAction[] = [];
  const notFound: string[] = [];

  for (const change of parsedChanges) {
    const target = change.line.toLowerCase();
    const sectionHint = change.section?.toLowerCase() ?? "";

    let matched =
      sectionHint !== ""
        ? candidates.find(
            (c) =>
              !taken.has(c.index) &&
              c.sectionHeading === sectionHint &&
              c.normalized === target,
          )
        : undefined;

    if (!matched) {
      matched = candidates.find(
        (c) => !taken.has(c.index) && c.normalized === target,
      );
    }

    if (!matched) {
      notFound.push(change.line);
      continue;
    }

    taken.add(matched.index);
    actions.push(
      change.newText !== undefined
        ? {
            action: "decrement",
            oldText: change.line,
            newText: change.newText,
            ...(change.section !== undefined
              ? { section: change.section }
              : {}),
          }
        : {
            action: "delete",
            oldText: change.line,
            ...(change.section !== undefined
              ? { section: change.section }
              : {}),
          },
    );
  }

  if (actions.length === 0) {
    return toolSuccess({ updated: 0, notFound });
  }

  const { updated } = await pantry.applyUpdates(actions);
  return toolSuccess({ updated, notFound });
}

function parseShoppingItemArg(
  value: unknown,
  name: string,
): string | AgentToolError {
  if (typeof value !== "string") {
    return toolError("invalid_arguments", `${name} must be a string.`);
  }
  const cleaned = value.trim().replace(LEADING_BULLET_RE, "").trim();
  const len = codePointLength(cleaned);
  if (len === 0) {
    return toolError("invalid_arguments", `${name} cannot be blank.`);
  }
  if (len > LINE_LIMIT) {
    return toolError(
      "invalid_arguments",
      `${name} must be at most ${LINE_LIMIT} characters.`,
    );
  }
  return cleaned;
}

/** An idea's text: 1 to 500 characters on one line (ideas are read line by line). */
function parseIdeaTextArg(value: unknown): string | AgentToolError {
  const text = parseNonBlankStringArg(value, "text", IDEA_LIMIT);
  if (isErrorResult(text)) return text;
  if (LINE_BREAK_RE.test(text)) {
    return toolError(
      "invalid_arguments",
      "text must be one line: an idea cannot contain a line break.",
    );
  }
  return text;
}

function splitIdeasText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export async function readShoppingListForKitchen(
  kitchenId: string,
): Promise<AgentToolResult> {
  if (!connected["shopping-list"]) {
    return toolError(
      "not_connected",
      "The shopping list hook is not connected.",
    );
  }
  const { items } = await hook("shopping-list", kitchenId).list();
  return toolSuccess({
    items: items.map((entry) => ({
      raw: entry.raw,
      item: entry.item,
      forRecipe: entry.forRecipe,
    })),
  });
}

export async function addShoppingItemsForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const rawItems = parseObjectListArg(args.items, "items");
  if (isErrorResult(rawItems)) return rawItems;

  const parsedItems: ShoppingListAddition[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i]!;
    const item = parseShoppingItemArg(entry.item, `items[${i}].item`);
    if (isErrorResult(item)) return item;

    let forRecipe: string | null = null;
    if (entry.forRecipe !== undefined && entry.forRecipe !== null) {
      if (typeof entry.forRecipe !== "string") {
        return toolError(
          "invalid_arguments",
          `items[${i}].forRecipe must be a string or null.`,
        );
      }
      const trimmedFor = entry.forRecipe.trim();
      if (codePointLength(trimmedFor) > LINE_LIMIT) {
        return toolError(
          "invalid_arguments",
          `items[${i}].forRecipe must be at most ${LINE_LIMIT} characters.`,
        );
      }
      forRecipe = trimmedFor.length > 0 ? trimmedFor : null;
    }

    parsedItems.push({ item, forRecipe });
  }

  if (!connected["shopping-list"]) {
    return toolError(
      "not_connected",
      "The shopping list hook is not connected.",
    );
  }

  const { added } = await hook("shopping-list", kitchenId).add(parsedItems);
  return toolSuccess({ added });
}

export async function removeShoppingItemForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  // A leading bullet is stripped first, as the tablet's remove does (`_app.ts`).
  const item = parseShoppingItemArg(args.item, "item");
  if (isErrorResult(item)) return item;

  if (!connected["shopping-list"]) {
    return toolError(
      "not_connected",
      "The shopping list hook is not connected.",
    );
  }

  const { removed } = await hook("shopping-list", kitchenId).remove(item);
  return toolSuccess({ removed });
}

export async function clearShoppingListForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  if (args.confirm !== true) {
    return toolError(
      "invalid_arguments",
      "confirm must be the boolean true to clear the shopping list.",
    );
  }

  if (!connected["shopping-list"]) {
    return toolError(
      "not_connected",
      "The shopping list hook is not connected.",
    );
  }

  const { cleared } = await hook("shopping-list", kitchenId).clear();
  return toolSuccess({ cleared });
}

export async function readIdeasForKitchen(
  kitchenId: string,
): Promise<AgentToolResult> {
  if (!connected.ideas) {
    return toolError("not_connected", "The ideas hook is not connected.");
  }
  const text = await hook("ideas", kitchenId).readText();
  return toolSuccess({ ideas: splitIdeasText(text) });
}

export async function addIdeaForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const text = parseIdeaTextArg(args.text);
  if (isErrorResult(text)) return text;

  if (!connected.ideas) {
    return toolError("not_connected", "The ideas hook is not connected.");
  }

  const ideas = hook("ideas", kitchenId);
  const existing = splitIdeasText(await ideas.readText());
  const target = text.toLowerCase();
  if (existing.some((line) => line.toLowerCase() === target)) {
    return toolSuccess({ added: false });
  }

  await ideas.append(text);
  return toolSuccess({ added: true });
}

export async function removeIdeaForKitchen(
  kitchenId: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const text = parseIdeaTextArg(args.text);
  if (isErrorResult(text)) return text;

  if (!connected.ideas) {
    return toolError("not_connected", "The ideas hook is not connected.");
  }

  const { removed } = await hook("ideas", kitchenId).remove(text);
  return toolSuccess({ removed });
}

const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(
  AGENT_MCP_TOOLS.map((tool) => tool.name),
);

/** Whether any string in the arguments, at any depth, holds U+0000 (Postgres refuses it in text). */
function containsNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(containsNul);
  if (isPlainObject(value)) return Object.values(value).some(containsNul);
  return false;
}

export async function handleAgentToolCall(
  kitchenId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult | null> {
  if (!AGENT_TOOL_NAMES.has(toolName)) return null;
  if (containsNul(args)) {
    return toolError(
      "invalid_arguments",
      "Arguments cannot contain a NUL character (U+0000).",
    );
  }
  switch (toolName) {
    case "list_unrated_cooks":
      return listUnratedCooks(kitchenId, args);
    case "rate_cook":
      return rateCookByEntryId(kitchenId, args);
    case "add_cook_note":
      return addCookNoteByEntryId(kitchenId, args);
    case "log_cook":
      return logCookFromAgent(kitchenId, args);
    case "read_pantry":
      return readPantryForKitchen(kitchenId);
    case "add_pantry_items":
      return addPantryItemsForKitchen(kitchenId, args);
    case "change_pantry_items":
      return changePantryItemsForKitchen(kitchenId, args);
    case "read_shopping_list":
      return readShoppingListForKitchen(kitchenId);
    case "add_shopping_items":
      return addShoppingItemsForKitchen(kitchenId, args);
    case "remove_shopping_item":
      return removeShoppingItemForKitchen(kitchenId, args);
    case "clear_shopping_list":
      return clearShoppingListForKitchen(kitchenId, args);
    case "read_ideas":
      return readIdeasForKitchen(kitchenId);
    case "add_idea":
      return addIdeaForKitchen(kitchenId, args);
    case "remove_idea":
      return removeIdeaForKitchen(kitchenId, args);
    default:
      return null;
  }
}

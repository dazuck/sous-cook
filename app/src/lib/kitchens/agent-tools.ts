import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { authUser, db, kitchenCookLog, kitchens, members } from "@/lib/db";
import { cookLogTimestamp, normalizeRecipeName } from "@/lib/hooks/cook-log";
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
const TITLE_LIMIT = 200;
const MAX_UNRATED_COOKS_LIMIT = 100;
const MAX_UNRATED_DAYS = 14;
const DEFAULT_UNRATED_DAYS = 1;
const MAX_FUTURE_MS = 5 * 60 * 1000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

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
            "Optional ISO 8601 timestamp for when the dish was cooked (defaults to now; at most 5 minutes in the future).",
        },
      },
      required: ["recipeTitle"],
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
    if (typeof args.cookedAt !== "string") {
      return toolError(
        "invalid_arguments",
        "cookedAt must be an ISO 8601 date string.",
      );
    }
    const trimmedAt = args.cookedAt.trim();
    if (!ISO_DATE_RE.test(trimmedAt)) {
      return toolError(
        "invalid_arguments",
        "cookedAt must be a valid ISO 8601 date string.",
      );
    }
    const parsedMs = Date.parse(trimmedAt);
    if (!Number.isFinite(parsedMs)) {
      return toolError(
        "invalid_arguments",
        "cookedAt must be a valid ISO 8601 date string.",
      );
    }
    if (parsedMs > now.getTime() + MAX_FUTURE_MS) {
      return toolError(
        "invalid_arguments",
        "cookedAt cannot be more than 5 minutes in the future.",
      );
    }
    cookedAt = new Date(parsedMs);
  }

  const timestampText = cookLogTimestamp(cookedAt);
  const cookedDay = timestampText.slice(0, 10);
  const normalizedTitle = normalizeRecipeName(recipeTitle);
  const heldBack = rating !== null && rating <= 3;

  const outcome = await db.transaction(async (tx) => {
    await tx
      .select({ id: kitchens.id })
      .from(kitchens)
      .where(eq(kitchens.id, kitchenId))
      .for("update");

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

export async function handleAgentToolCall(
  kitchenId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult | null> {
  switch (toolName) {
    case "list_unrated_cooks":
      return listUnratedCooks(kitchenId, args);
    case "rate_cook":
      return rateCookByEntryId(kitchenId, args);
    case "add_cook_note":
      return addCookNoteByEntryId(kitchenId, args);
    case "log_cook":
      return logCookFromAgent(kitchenId, args);
    default:
      return null;
  }
}

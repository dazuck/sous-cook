/**
 * The kitchen agent's write path on the MCP endpoint (`/api/mcp`): unrated
 * cooks, rating and noting a cook, logging a cook, pantry, shopping list and
 * ideas. Every call goes through the real route handler with a per-kitchen
 * bearer token, against a real migrated PGlite database, with the six hooks
 * connected as shipped. Two kitchens are seeded in every test: whatever
 * kitchen A's token does, kitchen B's rows stay as they were.
 */

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { FakeProviderController } from "@/lib/__tests__/fake-provider";

vi.mock("@/lib/ai/providers/google", () => ({
  createGoogleProvider: () => fakeProvider.provider("google"),
}));
vi.mock("@/lib/ai/providers/anthropic", () => ({
  createAnthropicProvider: () => fakeProvider.provider("anthropic"),
}));
vi.mock("@/lib/db", async () =>
  (await import("../../../lib/__tests__/test-db")).mockDbModule(),
);

import * as dbModule from "@/lib/db";
import {
  db,
  kitchenCookLog,
  kitchenIdeas,
  kitchenPantryItems,
  kitchenPantrySections,
  kitchenQueue,
  kitchenShoppingList,
} from "@/lib/db";
import {
  homeKitchen,
  mintToken,
  seedKitchen,
  seedQueueRow,
  type KitchenRow,
  type MemberRow,
  type AuthUserRow,
} from "@/lib/__tests__/kitchens";
import { stubSignInEnv } from "@/lib/__tests__/test-auth";
import { resetDeploymentCheckForTests } from "@/lib/kitchens/deployment";
import { resetWebhookRateLimitsForTests } from "@/lib/kitchens/webhook-rate-limit";
import { cookLogTimestamp } from "@/lib/hooks/cook-log";
import { POST as mcpPost } from "./route";

const client = (dbModule as unknown as { client: PGlite }).client;
const fakeProvider = new FakeProviderController();

let kitchenA: KitchenRow;
let kitchenB: KitchenRow;
let memberA: MemberRow;
let userA: AuthUserRow;
let tokenA: string;
let tokenB: string;

const NEW_TOOLS = [
  "list_unrated_cooks",
  "rate_cook",
  "add_cook_note",
  "log_cook",
  "read_pantry",
  "add_pantry_items",
  "change_pantry_items",
  "read_shopping_list",
  "add_shopping_items",
  "remove_shopping_item",
  "clear_shopping_list",
  "read_ideas",
  "add_idea",
  "remove_idea",
] as const;

let rpcId = 1000;

interface ToolAnswer<T> {
  isError: boolean;
  payload: T;
}

/**
 * Calls one tool through the route and parses its text content. A JSON-RPC
 * error (an unknown tool, bad params) fails the test here, by name.
 */
async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<ToolAnswer<T>> {
  rpcId += 1;
  const res = await mcpPost(
    new Request("http://localhost:3000/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  expect(res.status, `${name}: HTTP status`).toBe(200);
  const body = (await res.json()) as {
    error?: { code: number; message: string };
    result?: { isError?: boolean; content: Array<{ type: string; text: string }> };
  };
  expect(body.error, `${name}: JSON-RPC error`).toBeUndefined();
  const text = body.result?.content?.[0]?.text;
  expect(typeof text, `${name}: text content`).toBe("string");
  return {
    isError: body.result?.isError === true,
    payload: JSON.parse(text as string) as T,
  };
}

/** The kitchen's day `offset` days before today, as `cooked_day` holds it. */
function kitchenDay(offset = 0): string {
  const today = cookLogTimestamp(new Date()).slice(0, 10);
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(y, m - 1, d - offset));
  return shifted.toISOString().slice(0, 10);
}

async function seedCook(
  kitchenId: string,
  fields: {
    title: string;
    day: string;
    hour?: string;
    rating?: number | null;
    notes?: string;
    queueId?: string | null;
    memberId?: string | null;
  },
) {
  const hour = fields.hour ?? "19:00";
  const [row] = await db
    .insert(kitchenCookLog)
    .values({
      kitchenId,
      recipeTitle: fields.title,
      timestampText: `${fields.day} ${hour}`,
      cookedDay: fields.day,
      cookedAt: new Date(`${fields.day}T${hour}:00Z`),
      cookedByMemberId: fields.memberId ?? null,
      rating: fields.rating ?? null,
      notes: fields.notes ?? "",
      queueId: fields.queueId ?? null,
    })
    .returning();
  if (!row) throw new Error("seedCook failed");
  return row;
}

async function cookRow(id: string) {
  const [row] = await db
    .select()
    .from(kitchenCookLog)
    .where(eq(kitchenCookLog.id, id))
    .limit(1);
  return row;
}

async function seedPantry(
  kitchenId: string,
  sections: Array<{ heading: string; items: string[] }>,
) {
  for (const section of sections) {
    const [s] = await db
      .insert(kitchenPantrySections)
      .values({ kitchenId, rawHeading: section.heading })
      .returning();
    if (!s) throw new Error("seedPantry failed");
    for (const text of section.items) {
      await db.insert(kitchenPantryItems).values({ kitchenId, sectionId: s.id, text });
    }
  }
}

async function pantryLines(kitchenId: string): Promise<string[]> {
  const rows = await db
    .select({ heading: kitchenPantrySections.rawHeading, text: kitchenPantryItems.text })
    .from(kitchenPantryItems)
    .innerJoin(kitchenPantrySections, eq(kitchenPantryItems.sectionId, kitchenPantrySections.id))
    .where(eq(kitchenPantryItems.kitchenId, kitchenId))
    .orderBy(asc(kitchenPantrySections.position), asc(kitchenPantryItems.position));
  return rows.map((r) => `${r.heading}: ${r.text}`);
}

async function shoppingLines(kitchenId: string): Promise<string[]> {
  const rows = await db
    .select({ line: kitchenShoppingList.line })
    .from(kitchenShoppingList)
    .where(eq(kitchenShoppingList.kitchenId, kitchenId))
    .orderBy(asc(kitchenShoppingList.position));
  return rows.map((r) => r.line);
}

async function ideaLines(kitchenId: string): Promise<string[]> {
  const rows = await db
    .select({ line: kitchenIdeas.line })
    .from(kitchenIdeas)
    .where(eq(kitchenIdeas.kitchenId, kitchenId))
    .orderBy(asc(kitchenIdeas.position));
  return rows.map((r) => r.line);
}

beforeEach(async () => {
  fakeProvider.reset();
  stubSignInEnv();
  resetDeploymentCheckForTests(db);
  resetWebhookRateLimitsForTests();

  await client.exec(
    "delete from kitchen_pantry_items; delete from kitchen_pantry_sections; delete from kitchen_shopping_list; delete from kitchen_ideas; delete from kitchen_pack_shares; delete from kitchen_packs; delete from kitchen_cook_log; delete from ai_usage; delete from conversation_logs; delete from kitchen_queue; delete from kitchen_webhook_tokens; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_user;",
  );
  await client.exec("delete from kitchens where slug <> 'home'");

  const seededA = await seedKitchen(db, { slug: "kitchen-a", name: "Kitchen A" });
  const seededB = await seedKitchen(db, { slug: "kitchen-b", name: "Kitchen B" });
  kitchenA = seededA.kitchen;
  kitchenB = seededB.kitchen;
  memberA = seededA.member;
  userA = seededA.user;

  tokenA = await mintToken(db, kitchenA.id, "agent-a");
  tokenB = await mintToken(db, kitchenB.id, "agent-b");
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetWebhookRateLimitsForTests();
});

describe("tools/list", () => {
  it("lists every agent tool with a description and an object input schema, beside the six existing tools", async () => {
    const res = await mcpPost(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const body = (await res.json()) as {
      result: {
        tools: Array<{ name: string; description: string; inputSchema: { type: string } }>;
      };
    };
    const byName = new Map(body.result.tools.map((t) => [t.name, t]));
    for (const name of [
      "queue_recipe",
      "read_cook_log",
      "get_kitchen_context",
      "list_shelf",
      "get_pack_authoring_guide",
      "save_pack",
      ...NEW_TOOLS,
    ]) {
      const tool = byName.get(name);
      expect(tool, `tool ${name}`).toBeDefined();
      expect(tool?.description.length ?? 0, `${name} description`).toBeGreaterThan(10);
      expect(tool?.inputSchema.type, `${name} inputSchema`).toBe("object");
    }
    expect(body.result.tools).toHaveLength(6 + NEW_TOOLS.length);
  });
});

describe("list_unrated_cooks", () => {
  it("returns the token kitchen's unrated cooks from today and yesterday, newest first, and nothing of another kitchen's", async () => {
    const today = kitchenDay(0);
    const yesterday = kitchenDay(1);
    const older = kitchenDay(2);
    const queued = await seedQueueRow(db, kitchenA.id, { status: "completed" });
    await seedCook(kitchenA.id, {
      title: "Tonight's Dal",
      day: today,
      hour: "19:30",
      queueId: queued.id,
      memberId: memberA.id,
      notes: "Doubled the ginger",
    });
    await seedCook(kitchenA.id, { title: "Lunch Soup", day: today, hour: "12:00" });
    await seedCook(kitchenA.id, { title: "Yesterday's Tacos", day: yesterday });
    await seedCook(kitchenA.id, { title: "Rated Pasta", day: today, rating: 4 });
    await seedCook(kitchenA.id, { title: "Old Unrated Stew", day: older });
    await seedCook(kitchenB.id, { title: "Kitchen B Secret Curry", day: today });

    const { isError, payload } = await callTool<{
      cooks: Array<{
        id: string;
        queueId: string | null;
        recipeTitle: string;
        cookedDay: string;
        timestampText: string;
        cookedAt: string;
        cookedByName: string | null;
        notes: string;
      }>;
    }>("list_unrated_cooks", { kitchenId: kitchenB.id }, tokenA);

    expect(isError).toBe(false);
    expect(payload.cooks.map((c) => c.recipeTitle)).toEqual([
      "Tonight's Dal",
      "Lunch Soup",
      "Yesterday's Tacos",
    ]);
    const dal = payload.cooks[0];
    expect(dal).toMatchObject({
      queueId: queued.id,
      cookedDay: today,
      timestampText: `${today} 19:30`,
      cookedAt: new Date(`${today}T19:30:00Z`).toISOString(),
      cookedByName: userA.name,
      notes: "Doubled the ginger",
    });
    expect(typeof dal?.id).toBe("string");
    expect(JSON.stringify(payload)).not.toContain("Kitchen B Secret Curry");

    const forB = await callTool<{ cooks: Array<{ recipeTitle: string }> }>(
      "list_unrated_cooks",
      {},
      tokenB,
    );
    expect(forB.payload.cooks.map((c) => c.recipeTitle)).toEqual(["Kitchen B Secret Curry"]);
  });

  it("widens or narrows the window with days (0 to 14) and refuses anything else", async () => {
    await seedCook(kitchenA.id, { title: "Today", day: kitchenDay(0) });
    await seedCook(kitchenA.id, { title: "Three Days Ago", day: kitchenDay(3) });
    await seedCook(kitchenA.id, { title: "Fifteen Days Ago", day: kitchenDay(15) });

    const todayOnly = await callTool<{ cooks: Array<{ recipeTitle: string }> }>(
      "list_unrated_cooks",
      { days: 0 },
      tokenA,
    );
    expect(todayOnly.payload.cooks.map((c) => c.recipeTitle)).toEqual(["Today"]);

    const three = await callTool<{ cooks: Array<{ recipeTitle: string }> }>(
      "list_unrated_cooks",
      { days: 3 },
      tokenA,
    );
    expect(three.payload.cooks.map((c) => c.recipeTitle)).toEqual(["Today", "Three Days Ago"]);

    const fourteen = await callTool<{ cooks: Array<{ recipeTitle: string }> }>(
      "list_unrated_cooks",
      { days: 14 },
      tokenA,
    );
    expect(fourteen.payload.cooks.map((c) => c.recipeTitle)).toEqual(["Today", "Three Days Ago"]);

    for (const days of [-1, 15, 1.5, "2", null]) {
      const bad = await callTool<{ error: string }>("list_unrated_cooks", { days }, tokenA);
      expect(bad.isError, `days=${JSON.stringify(days)}`).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
  });
});

describe("rate_cook", () => {
  it("rates a cook the way the app's own rating does: closes its ask, holds back a low rating, sets the note", async () => {
    const queued = await seedQueueRow(db, kitchenA.id, {
      status: "completed",
      completedAt: new Date(),
    });
    const cook = await seedCook(kitchenA.id, {
      title: "Weeknight Beans",
      day: kitchenDay(0),
      queueId: queued.id,
    });

    const { isError, payload } = await callTool<{
      entry: {
        id: string;
        recipeTitle: string;
        cookedDay: string;
        timestampText: string;
        rating: number | null;
        notes: string;
        heldBack: boolean;
      };
      previousRating: number | null;
    }>("rate_cook", { entryId: cook.id, rating: 2, note: "  Too salty  " }, tokenA);

    expect(isError).toBe(false);
    expect(payload.previousRating).toBeNull();
    expect(payload.entry).toMatchObject({
      id: cook.id,
      recipeTitle: "Weeknight Beans",
      rating: 2,
      notes: "Too salty",
      heldBack: true,
    });

    const stored = await cookRow(cook.id);
    expect(stored?.rating).toBe(2);
    expect(stored?.notes).toBe("Too salty");
    expect(stored?.heldBack).toBe(true);
    expect(stored?.noteUpdatedAt).not.toBeNull();

    const [queueAfter] = await db
      .select({ ratingClosedAt: kitchenQueue.ratingClosedAt })
      .from(kitchenQueue)
      .where(eq(kitchenQueue.id, queued.id));
    expect(queueAfter?.ratingClosedAt).not.toBeNull();
  });

  it("adds a note on a new line after the cook's existing note, and re-rates a rated cook, answering the previous rating", async () => {
    const cook = await seedCook(kitchenA.id, {
      title: "Sunday Roast",
      day: kitchenDay(1),
      rating: 3,
      notes: "Rested 20 min",
    });

    const { isError, payload } = await callTool<{
      entry: { rating: number; notes: string; heldBack: boolean };
      previousRating: number | null;
    }>("rate_cook", { entryId: cook.id, rating: 5, note: "Crackling was perfect" }, tokenA);

    expect(isError).toBe(false);
    expect(payload.previousRating).toBe(3);
    expect(payload.entry.rating).toBe(5);
    expect(payload.entry.notes).toBe("Rested 20 min\nCrackling was perfect");
    expect(payload.entry.heldBack).toBe(false);

    const withoutNote = await callTool<{ entry: { rating: number; notes: string } }>(
      "rate_cook",
      { entryId: cook.id, rating: 4 },
      tokenA,
    );
    expect(withoutNote.payload.entry).toMatchObject({
      rating: 4,
      notes: "Rested 20 min\nCrackling was perfect",
    });
  });

  it("refuses a rating outside 1 to 5, a missing or malformed entry id, and a blank note, writing nothing", async () => {
    const cook = await seedCook(kitchenA.id, { title: "Fish Pie", day: kitchenDay(0), notes: "kept" });

    const badArgs: Array<Record<string, unknown>> = [
      { entryId: cook.id, rating: 0 },
      { entryId: cook.id, rating: 6 },
      { entryId: cook.id, rating: 3.5 },
      { entryId: cook.id, rating: "4" },
      { entryId: cook.id },
      { rating: 4 },
      { entryId: "not-a-uuid", rating: 4 },
      { entryId: 42, rating: 4 },
      { entryId: cook.id, rating: 4, note: "   " },
      { entryId: cook.id, rating: 4, note: 7 },
    ];
    for (const args of badArgs) {
      const bad = await callTool<{ error: string; message: string }>("rate_cook", args, tokenA);
      expect(bad.isError, JSON.stringify(args)).toBe(true);
      expect(bad.payload.error, JSON.stringify(args)).toBe("invalid_arguments");
      expect(typeof bad.payload.message).toBe("string");
    }

    const stored = await cookRow(cook.id);
    expect(stored?.rating).toBeNull();
    expect(stored?.notes).toBe("kept");
  });

  it("refuses a note that would take the cook's note past 500 characters, writing neither note nor rating", async () => {
    const existing = "a".repeat(450);
    const cook = await seedCook(kitchenA.id, { title: "Long Notes Stew", day: kitchenDay(0), notes: existing });

    const tooLong = await callTool<{ error: string }>(
      "rate_cook",
      { entryId: cook.id, rating: 4, note: "b".repeat(50) },
      tokenA,
    );
    expect(tooLong.isError).toBe(true);
    expect(tooLong.payload.error).toBe("note_too_long");
    const stored = await cookRow(cook.id);
    expect(stored?.rating).toBeNull();
    expect(stored?.notes).toBe(existing);

    // 450 + newline + 49 = 500 code points: allowed. Emoji count as one each.
    const fits = await callTool<{ entry: { notes: string } }>(
      "rate_cook",
      { entryId: cook.id, rating: 4, note: "🍲".repeat(49) },
      tokenA,
    );
    expect(fits.isError).toBe(false);
    expect([...fits.payload.entry.notes]).toHaveLength(500);
  });

  it("answers another kitchen's cook exactly as an unknown one, and leaves it alone", async () => {
    const theirs = await seedCook(kitchenB.id, { title: "B's Cake", day: kitchenDay(0), notes: "B only" });

    const cross = await callTool<{ error: string; message: string }>(
      "rate_cook",
      { entryId: theirs.id, rating: 1, note: "from A" },
      tokenA,
    );
    const unknown = await callTool<{ error: string; message: string }>(
      "rate_cook",
      { entryId: randomUUID(), rating: 1, note: "from A" },
      tokenA,
    );
    expect(cross.isError).toBe(true);
    expect(cross.payload.error).toBe("not_found");
    expect(unknown.isError).toBe(true);
    expect(cross.payload).toEqual(unknown.payload);

    const stored = await cookRow(theirs.id);
    expect(stored?.rating).toBeNull();
    expect(stored?.notes).toBe("B only");
  });
});

describe("add_cook_note", () => {
  it("adds a note without touching the rating or closing the ask", async () => {
    const queued = await seedQueueRow(db, kitchenA.id, {
      status: "completed",
      completedAt: new Date(),
    });
    const cook = await seedCook(kitchenA.id, {
      title: "Green Curry",
      day: kitchenDay(0),
      queueId: queued.id,
      rating: null,
    });

    const first = await callTool<{ entry: { notes: string; rating: number | null } }>(
      "add_cook_note",
      { entryId: cook.id, note: "Next time: less fish sauce" },
      tokenA,
    );
    expect(first.isError).toBe(false);
    expect(first.payload.entry).toMatchObject({ notes: "Next time: less fish sauce", rating: null });

    const second = await callTool<{ entry: { notes: string } }>(
      "add_cook_note",
      { entryId: cook.id, note: "Kids loved it" },
      tokenA,
    );
    expect(second.payload.entry.notes).toBe("Next time: less fish sauce\nKids loved it");

    const stored = await cookRow(cook.id);
    expect(stored?.rating).toBeNull();
    expect(stored?.noteUpdatedAt).not.toBeNull();
    const [queueAfter] = await db
      .select({ ratingClosedAt: kitchenQueue.ratingClosedAt })
      .from(kitchenQueue)
      .where(eq(kitchenQueue.id, queued.id));
    expect(queueAfter?.ratingClosedAt).toBeNull();
  });

  it("refuses a blank note or a malformed id, and answers another kitchen's cook as not found", async () => {
    const theirs = await seedCook(kitchenB.id, { title: "B's Bread", day: kitchenDay(0) });
    const mine = await seedCook(kitchenA.id, { title: "A's Bread", day: kitchenDay(0) });

    for (const args of [
      { entryId: mine.id, note: "" },
      { entryId: mine.id },
      { entryId: "nope", note: "x" },
    ]) {
      const bad = await callTool<{ error: string }>("add_cook_note", args, tokenA);
      expect(bad.isError, JSON.stringify(args)).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }

    const cross = await callTool<{ error: string }>(
      "add_cook_note",
      { entryId: theirs.id, note: "from A" },
      tokenA,
    );
    expect(cross.isError).toBe(true);
    expect(cross.payload.error).toBe("not_found");
    expect((await cookRow(theirs.id))?.notes).toBe("");
  });
});

describe("log_cook", () => {
  it("logs a cook made without the tablet into the token's kitchen, timestamped in the kitchen's zone", async () => {
    const before = Date.now();
    const { isError, payload } = await callTool<{
      entry: {
        id: string;
        recipeTitle: string;
        cookedDay: string;
        timestampText: string;
        rating: number | null;
        notes: string;
        heldBack: boolean;
      };
    }>(
      "log_cook",
      { recipeTitle: "  Grandma's Latkes ", rating: 5, note: "Extra crispy", kitchenId: kitchenB.id },
      tokenA,
    );
    expect(isError).toBe(false);
    expect(payload.entry).toMatchObject({
      recipeTitle: "Grandma's Latkes",
      rating: 5,
      notes: "Extra crispy",
      heldBack: false,
    });
    expect(payload.entry.timestampText).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(payload.entry.cookedDay).toBe(payload.entry.timestampText.slice(0, 10));
    expect(payload.entry.cookedDay).toBe(kitchenDay(0));

    const stored = await cookRow(payload.entry.id);
    expect(stored?.kitchenId).toBe(kitchenA.id);
    expect(stored?.queueId).toBeNull();
    expect(stored?.cookedByMemberId).toBeNull();
    expect(stored?.cookedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(stored?.timestampText).toBe(cookLogTimestamp(stored?.cookedAt as Date));

    const logA = await callTool<{ entries: Array<{ recipeTitle: string }> }>("read_cook_log", {}, tokenA);
    expect(logA.payload.entries.map((e) => e.recipeTitle)).toContain("Grandma's Latkes");
    const logB = await callTool<{ entries: Array<{ recipeTitle: string }> }>("read_cook_log", {}, tokenB);
    expect(logB.payload.entries).toEqual([]);
  });

  it("takes an earlier cookedAt, holds back a low rating, and refuses a future or unreadable time", async () => {
    const at = new Date(Date.now() - 26 * 3600 * 1000);
    const earlier = await callTool<{ entry: { id: string; timestampText: string; heldBack: boolean } }>(
      "log_cook",
      { recipeTitle: "Burnt Toast", rating: 1, cookedAt: at.toISOString() },
      tokenA,
    );
    expect(earlier.isError).toBe(false);
    expect(earlier.payload.entry.timestampText).toBe(cookLogTimestamp(at));
    expect(earlier.payload.entry.heldBack).toBe(true);
    expect((await cookRow(earlier.payload.entry.id))?.cookedAt.toISOString()).toBe(at.toISOString());

    for (const cookedAt of [
      new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      "last tuesday",
      12345,
    ]) {
      const bad = await callTool<{ error: string }>(
        "log_cook",
        { recipeTitle: "Time Travel Soup", cookedAt },
        tokenA,
      );
      expect(bad.isError, JSON.stringify(cookedAt)).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
  });

  it("refuses a second log of the same dish on the same kitchen day, naming the entry already there", async () => {
    const first = await callTool<{ entry: { id: string } }>(
      "log_cook",
      { recipeTitle: "Shakshuka" },
      tokenA,
    );
    expect(first.isError).toBe(false);

    const again = await callTool<{ error: string; entryId: string }>(
      "log_cook",
      { recipeTitle: "  SHAKSHUKA  ", rating: 4 },
      tokenA,
    );
    expect(again.isError).toBe(true);
    expect(again.payload.error).toBe("already_logged");
    expect(again.payload.entryId).toBe(first.payload.entry.id);

    const rows = await db
      .select()
      .from(kitchenCookLog)
      .where(eq(kitchenCookLog.kitchenId, kitchenA.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.rating).toBeNull();

    // Kitchen B logging the same dish is its own business.
    const inB = await callTool<{ entry: { id: string } }>("log_cook", { recipeTitle: "Shakshuka" }, tokenB);
    expect(inB.isError).toBe(false);
  });

  it("refuses a blank or over-long title and a rating outside 1 to 5", async () => {
    for (const args of [
      { recipeTitle: "   " },
      {},
      { recipeTitle: "x".repeat(201) },
      { recipeTitle: "Ok Title", rating: 9 },
      { recipeTitle: "Ok Title", note: "" },
    ]) {
      const bad = await callTool<{ error: string }>("log_cook", args, tokenA);
      expect(bad.isError, JSON.stringify(args)).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
    const rows = await db.select().from(kitchenCookLog).where(eq(kitchenCookLog.kitchenId, kitchenA.id));
    expect(rows).toHaveLength(0);
  });
});

describe("pantry tools", () => {
  beforeEach(async () => {
    await seedPantry(kitchenA.id, [
      { heading: "Fridge", items: ["2 avocados", "Feta (half block)"] },
      { heading: "Pantry", items: ["Red lentils", "Rice"] },
      { heading: "Our setup", items: ["Gas hob, small oven"] },
    ]);
    await seedPantry(kitchenB.id, [
      { heading: "Fridge", items: ["2 avocados", "B's secret sauce"] },
    ]);
  });

  it("read_pantry returns the token kitchen's sections in order, marking which hold food", async () => {
    const { isError, payload } = await callTool<{
      sections: Array<{ heading: string; food: boolean; items: string[] }>;
    }>("read_pantry", { kitchenId: kitchenB.id }, tokenA);
    expect(isError).toBe(false);
    expect(payload.sections).toEqual([
      { heading: "Fridge", food: true, items: ["2 avocados", "Feta (half block)"] },
      { heading: "Pantry", food: true, items: ["Red lentils", "Rice"] },
      { heading: "Our setup", food: false, items: ["Gas hob, small oven"] },
    ]);
    expect(JSON.stringify(payload)).not.toContain("secret sauce");
  });

  it("add_pantry_items adds lines to the closest food section and skips lines the pantry already holds", async () => {
    const { isError, payload } = await callTool<{ added: number; skipped: string[] }>(
      "add_pantry_items",
      {
        items: [
          { text: "1 lb ground beef", section: "fridge" },
          { text: "red LENTILS", section: "Pantry" },
          { text: "Smoked paprika" },
          { text: "1 lb ground beef", section: "Fridge" },
        ],
      },
      tokenA,
    );
    expect(isError).toBe(false);
    expect(payload).toEqual({ added: 2, skipped: ["red LENTILS", "1 lb ground beef"] });
    expect(await pantryLines(kitchenA.id)).toEqual([
      "Fridge: 2 avocados",
      "Fridge: Feta (half block)",
      "Fridge: 1 lb ground beef",
      "Fridge: Smoked paprika",
      "Pantry: Red lentils",
      "Pantry: Rice",
      "Our setup: Gas hob, small oven",
    ]);
    expect(await pantryLines(kitchenB.id)).toEqual(["Fridge: 2 avocados", "Fridge: B's secret sauce"]);
  });

  it("change_pantry_items replaces or removes the named lines in food sections only, reporting lines it could not find", async () => {
    const { isError, payload } = await callTool<{ updated: number; notFound: string[] }>(
      "change_pantry_items",
      {
        changes: [
          { line: "2 AVOCADOS", newText: "1 avocado" },
          { line: "Rice" },
          { line: "Gas hob, small oven" },
          { line: "Saffron" },
        ],
      },
      tokenA,
    );
    expect(isError).toBe(false);
    expect(payload).toEqual({ updated: 2, notFound: ["Gas hob, small oven", "Saffron"] });
    expect(await pantryLines(kitchenA.id)).toEqual([
      "Fridge: 1 avocado",
      "Fridge: Feta (half block)",
      "Pantry: Red lentils",
      "Our setup: Gas hob, small oven",
    ]);
    expect(await pantryLines(kitchenB.id)).toEqual(["Fridge: 2 avocados", "Fridge: B's secret sauce"]);
  });

  it("refuses empty, oversized or malformed lists, writing nothing", async () => {
    const before = await pantryLines(kitchenA.id);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["add_pantry_items", { items: [] }],
      ["add_pantry_items", {}],
      ["add_pantry_items", { items: [{ text: "  " }] }],
      ["add_pantry_items", { items: [{ text: "x".repeat(201) }] }],
      ["add_pantry_items", { items: Array.from({ length: 51 }, (_, i) => ({ text: `item ${i}` })) }],
      ["add_pantry_items", { items: ["just a string"] }],
      ["change_pantry_items", { changes: [] }],
      ["change_pantry_items", { changes: [{ newText: "no line" }] }],
      ["change_pantry_items", { changes: [{ line: "Rice", newText: "   " }] }],
      ["change_pantry_items", { changes: Array.from({ length: 51 }, () => ({ line: "Rice" })) }],
    ];
    for (const [name, args] of cases) {
      const bad = await callTool<{ error: string }>(name, args, tokenA);
      expect(bad.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
    expect(await pantryLines(kitchenA.id)).toEqual(before);
  });
});

describe("shopping list tools", () => {
  beforeEach(async () => {
    await db.insert(kitchenShoppingList).values([
      { kitchenId: kitchenA.id, line: "Lemons (2) — Tuesday beans" },
      { kitchenId: kitchenA.id, line: "Milk" },
      { kitchenId: kitchenB.id, line: "Lemons" },
      { kitchenId: kitchenB.id, line: "B's flour" },
    ]);
  });

  it("reads, adds and removes on the token kitchen's list only", async () => {
    const read = await callTool<{ items: Array<{ raw: string; item: string; forRecipe: string | null }> }>(
      "read_shopping_list",
      { kitchenId: kitchenB.id },
      tokenA,
    );
    expect(read.isError).toBe(false);
    expect(read.payload.items).toEqual([
      { raw: "Lemons (2) — Tuesday beans", item: "Lemons (2)", forRecipe: "Tuesday beans" },
      { raw: "Milk", item: "Milk", forRecipe: null },
    ]);

    const added = await callTool<{ added: string[] }>(
      "add_shopping_items",
      { items: [{ item: "Coriander", forRecipe: "Green curry" }, { item: "- lemons" }, { item: "Eggs" }] },
      tokenA,
    );
    expect(added.isError).toBe(false);
    expect(added.payload.added).toEqual(["Coriander — Green curry", "Eggs"]);

    const removed = await callTool<{ removed: boolean }>("remove_shopping_item", { item: "lemons" }, tokenA);
    expect(removed.payload.removed).toBe(true);
    const removedAgain = await callTool<{ removed: boolean }>("remove_shopping_item", { item: "lemons" }, tokenA);
    expect(removedAgain.payload.removed).toBe(false);

    expect(await shoppingLines(kitchenA.id)).toEqual(["Milk", "Coriander — Green curry", "Eggs"]);
    expect(await shoppingLines(kitchenB.id)).toEqual(["Lemons", "B's flour"]);
  });

  it("clears the list only when asked with confirm: true, and only the token kitchen's", async () => {
    for (const args of [{}, { confirm: false }, { confirm: "true" }]) {
      const refused = await callTool<{ error: string }>("clear_shopping_list", args, tokenA);
      expect(refused.isError, JSON.stringify(args)).toBe(true);
      expect(refused.payload.error).toBe("invalid_arguments");
    }
    expect(await shoppingLines(kitchenA.id)).toHaveLength(2);

    const cleared = await callTool<{ cleared: number }>("clear_shopping_list", { confirm: true }, tokenA);
    expect(cleared.isError).toBe(false);
    expect(cleared.payload.cleared).toBe(2);
    expect(await shoppingLines(kitchenA.id)).toEqual([]);
    expect(await shoppingLines(kitchenB.id)).toEqual(["Lemons", "B's flour"]);
  });

  it("refuses empty, oversized or malformed items, writing nothing", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["add_shopping_items", { items: [] }],
      ["add_shopping_items", { items: [{ item: "   " }] }],
      ["add_shopping_items", { items: [{ item: "x".repeat(201) }] }],
      ["add_shopping_items", { items: [{ item: "Ok", forRecipe: "y".repeat(201) }] }],
      ["add_shopping_items", { items: Array.from({ length: 51 }, (_, i) => ({ item: `thing ${i}` })) }],
      ["remove_shopping_item", {}],
      ["remove_shopping_item", { item: "  " }],
    ];
    for (const [name, args] of cases) {
      const bad = await callTool<{ error: string }>(name, args, tokenA);
      expect(bad.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
    expect(await shoppingLines(kitchenA.id)).toEqual(["Lemons (2) — Tuesday beans", "Milk"]);
  });
});

describe("ideas tools", () => {
  beforeEach(async () => {
    await db.insert(kitchenIdeas).values([
      { kitchenId: kitchenA.id, line: "Mapo tofu — https://example.com/mapo" },
      { kitchenId: kitchenA.id, line: "Lemon drizzle cake" },
      { kitchenId: kitchenB.id, line: "Lemon drizzle cake" },
    ]);
  });

  it("reads, adds and removes ideas in the token kitchen only", async () => {
    const read = await callTool<{ ideas: string[] }>("read_ideas", { kitchenId: kitchenB.id }, tokenA);
    expect(read.isError).toBe(false);
    expect(read.payload.ideas).toEqual(["Mapo tofu — https://example.com/mapo", "Lemon drizzle cake"]);

    const added = await callTool<{ added: boolean }>("add_idea", { text: "  Birria tacos  " }, tokenA);
    expect(added.payload.added).toBe(true);
    const duplicate = await callTool<{ added: boolean }>("add_idea", { text: "LEMON drizzle cake" }, tokenA);
    expect(duplicate.isError).toBe(false);
    expect(duplicate.payload.added).toBe(false);

    const removed = await callTool<{ removed: boolean }>("remove_idea", { text: "lemon drizzle CAKE" }, tokenA);
    expect(removed.payload.removed).toBe(true);
    const removedAgain = await callTool<{ removed: boolean }>("remove_idea", { text: "Lemon drizzle cake" }, tokenA);
    expect(removedAgain.payload.removed).toBe(false);

    expect(await ideaLines(kitchenA.id)).toEqual([
      "Mapo tofu — https://example.com/mapo",
      "Birria tacos",
    ]);
    expect(await ideaLines(kitchenB.id)).toEqual(["Lemon drizzle cake"]);
  });

  it("refuses a blank or over-long idea", async () => {
    for (const [name, args] of [
      ["add_idea", { text: "  " }],
      ["add_idea", {}],
      ["add_idea", { text: "x".repeat(501) }],
      ["remove_idea", { text: "" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const bad = await callTool<{ error: string }>(name, args, tokenA);
      expect(bad.isError, `${name} ${JSON.stringify(args).slice(0, 60)}`).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
    expect(await ideaLines(kitchenA.id)).toHaveLength(2);
  });
});

describe("single-kitchen mode (SOUS_SIGN_IN=off)", () => {
  it("serves the agent tools to the home kitchen's token", async () => {
    // Single-kitchen mode refuses a database holding any kitchen but "home".
    await client.exec(
      "delete from kitchen_cook_log; delete from kitchen_shopping_list; delete from kitchen_queue; delete from kitchen_webhook_tokens; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_user;",
    );
    await client.exec("delete from kitchens where slug <> 'home'");
    vi.stubEnv("SOUS_SIGN_IN", "off");
    resetDeploymentCheckForTests(db);
    const home = await homeKitchen(db);
    const homeToken = await mintToken(db, home.id, "home-agent");
    await seedCook(home.id, { title: "Home Chili", day: kitchenDay(0) });

    const unrated = await callTool<{ cooks: Array<{ id: string; recipeTitle: string }> }>(
      "list_unrated_cooks",
      {},
      homeToken,
    );
    expect(unrated.payload.cooks.map((c) => c.recipeTitle)).toEqual(["Home Chili"]);

    const rated = await callTool<{ entry: { rating: number } }>(
      "rate_cook",
      { entryId: unrated.payload.cooks[0]?.id, rating: 5 },
      homeToken,
    );
    expect(rated.payload.entry.rating).toBe(5);

    const added = await callTool<{ added: string[] }>("add_shopping_items", { items: [{ item: "Onions" }] }, homeToken);
    expect(added.payload.added).toEqual(["Onions"]);
    const rows = await db
      .select()
      .from(kitchenShoppingList)
      .where(and(eq(kitchenShoppingList.kitchenId, home.id), eq(kitchenShoppingList.line, "Onions")));
    expect(rows).toHaveLength(1);
  });
});

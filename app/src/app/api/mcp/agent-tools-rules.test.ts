/**
 * Additional rule-pinning tests for the kitchen agent's MCP tools that are
 * not already covered by `agent-tools.test.ts`. Calls the real route handler
 * against a real migrated PGlite database.
 */

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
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
  kitchenShoppingList,
} from "@/lib/db";
import {
  homeKitchen,
  mintToken,
  seedKitchen,
  type KitchenRow,
} from "@/lib/__tests__/kitchens";
import { stubSignInEnv } from "@/lib/__tests__/test-auth";
import { resetDeploymentCheckForTests } from "@/lib/kitchens/deployment";
import { resetWebhookRateLimitsForTests } from "@/lib/kitchens/webhook-rate-limit";
import { connected } from "@/lib/hooks/connected";
import { cookLogTimestamp } from "@/lib/hooks/cook-log";
import { POST as mcpPost } from "./route";

const client = (dbModule as unknown as { client: PGlite }).client;
const fakeProvider = new FakeProviderController();

let kitchenA: KitchenRow;
let kitchenB: KitchenRow;
let tokenA: string;

let rpcId = 5000;

interface ToolAnswer<T> {
  isError: boolean;
  payload: T;
}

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
    result?: {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
  };
  expect(body.error, `${name}: JSON-RPC error`).toBeUndefined();
  const text = body.result?.content?.[0]?.text;
  expect(typeof text, `${name}: text content`).toBe("string");
  return {
    isError: body.result?.isError === true,
    payload: JSON.parse(text as string) as T,
  };
}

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
    cookedAt?: Date;
    rating?: number | null;
    notes?: string;
    heldBack?: boolean;
    visibilityChosen?: boolean;
  },
) {
  const cookedAt = fields.cookedAt ?? new Date(`${fields.day}T19:00:00Z`);
  const [row] = await db
    .insert(kitchenCookLog)
    .values({
      kitchenId,
      recipeTitle: fields.title,
      timestampText: `${fields.day} 19:00`,
      cookedDay: fields.day,
      cookedAt,
      rating: fields.rating ?? null,
      notes: fields.notes ?? "",
      heldBack: fields.heldBack ?? false,
      visibilityChosen: fields.visibilityChosen ?? false,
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
      await db
        .insert(kitchenPantryItems)
        .values({ kitchenId, sectionId: s.id, text });
    }
  }
}

async function pantryLines(kitchenId: string): Promise<string[]> {
  const rows = await db
    .select({
      heading: kitchenPantrySections.rawHeading,
      text: kitchenPantryItems.text,
    })
    .from(kitchenPantryItems)
    .innerJoin(
      kitchenPantrySections,
      eq(kitchenPantryItems.sectionId, kitchenPantrySections.id),
    )
    .where(eq(kitchenPantryItems.kitchenId, kitchenId))
    .orderBy(
      asc(kitchenPantrySections.position),
      asc(kitchenPantryItems.position),
    );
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

  const seededA = await seedKitchen(db, {
    slug: "kitchen-a",
    name: "Kitchen A",
  });
  const seededB = await seedKitchen(db, {
    slug: "kitchen-b",
    name: "Kitchen B",
  });
  kitchenA = seededA.kitchen;
  kitchenB = seededB.kitchen;

  tokenA = await mintToken(db, kitchenA.id, "agent-rules-a");
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetWebhookRateLimitsForTests();
});

describe("Package 1 cook log rules", () => {
  it("lists the four cook-log agent tools directly after the six existing tools", async () => {
    const res = await mcpPost(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: { type: string };
        }>;
      };
    };
    expect(body.result.tools.slice(6, 10).map((t) => t.name)).toEqual([
      "list_unrated_cooks",
      "rate_cook",
      "add_cook_note",
      "log_cook",
    ]);
    for (const tool of body.result.tools.slice(6, 10)) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("list_unrated_cooks breaks cookedAt ties by position descending and caps at 100 entries", async () => {
    const today = kitchenDay(0);
    const sameTime = new Date(`${today}T18:00:00Z`);

    await seedCook(kitchenA.id, {
      title: "First Inserted",
      day: today,
      cookedAt: sameTime,
    });
    await seedCook(kitchenA.id, {
      title: "Second Inserted",
      day: today,
      cookedAt: sameTime,
    });

    const tie = await callTool<{ cooks: Array<{ recipeTitle: string }> }>(
      "list_unrated_cooks",
      { days: 0 },
      tokenA,
    );
    expect(tie.isError).toBe(false);
    expect(tie.payload.cooks.map((c) => c.recipeTitle)).toEqual([
      "Second Inserted",
      "First Inserted",
    ]);

    // Insert 103 more cooks (total 105) and verify the cap of 100.
    const extra = Array.from({ length: 103 }, (_, idx) => ({
      kitchenId: kitchenA.id,
      recipeTitle: `Dish ${idx}`,
      timestampText: `${today} 18:00`,
      cookedDay: today,
      cookedAt: sameTime,
      rating: null,
      notes: "",
    }));
    await db.insert(kitchenCookLog).values(extra);

    const capped = await callTool<{ cooks: Array<{ recipeTitle: string }> }>(
      "list_unrated_cooks",
      { days: 0 },
      tokenA,
    );
    expect(capped.isError).toBe(false);
    expect(capped.payload.cooks).toHaveLength(100);
    expect(capped.payload.cooks[0]?.recipeTitle).toBe("Dish 102");
  });

  it("rate_cook holds back rating 3, shows rating 4, and respects an existing explicit visibility choice", async () => {
    const c1 = await seedCook(kitchenA.id, {
      title: "Rating Three",
      day: kitchenDay(0),
    });
    const r3 = await callTool<{ entry: { heldBack: boolean } }>(
      "rate_cook",
      { entryId: c1.id, rating: 3 },
      tokenA,
    );
    expect(r3.isError).toBe(false);
    expect(r3.payload.entry.heldBack).toBe(true);

    const r4 = await callTool<{
      entry: { heldBack: boolean };
      previousRating: number | null;
    }>("rate_cook", { entryId: c1.id, rating: 4 }, tokenA);
    expect(r4.isError).toBe(false);
    expect(r4.payload.previousRating).toBe(3);
    expect(r4.payload.entry.heldBack).toBe(false);

    // Explicit visibilityChosen = true must stay preserved on re-rate.
    const c2 = await seedCook(kitchenA.id, {
      title: "Explicitly Shared Low Rating",
      day: kitchenDay(0),
      heldBack: false,
      visibilityChosen: true,
    });
    const r2 = await callTool<{ entry: { heldBack: boolean } }>(
      "rate_cook",
      { entryId: c2.id, rating: 2 },
      tokenA,
    );
    expect(r2.isError).toBe(false);
    expect(r2.payload.entry.heldBack).toBe(false);
  });

  it("add_cook_note enforces the 500-code-point joined limit, trims whitespace, and matches unknown/cross-kitchen payloads", async () => {
    const existing = "a".repeat(450);
    const mine = await seedCook(kitchenA.id, {
      title: "Long Note Pasta",
      day: kitchenDay(0),
      notes: existing,
    });
    const theirs = await seedCook(kitchenB.id, {
      title: "Kitchen B Soup",
      day: kitchenDay(0),
    });

    const tooLong = await callTool<{ error: string }>(
      "add_cook_note",
      { entryId: mine.id, note: "b".repeat(50) },
      tokenA,
    );
    expect(tooLong.isError).toBe(true);
    expect(tooLong.payload.error).toBe("note_too_long");
    expect((await cookRow(mine.id))?.notes).toBe(existing);

    const exact500 = await callTool<{ entry: { notes: string } }>(
      "add_cook_note",
      { entryId: mine.id, note: `  ${"🍲".repeat(49)}  ` },
      tokenA,
    );
    expect(exact500.isError).toBe(false);
    expect([...exact500.payload.entry.notes]).toHaveLength(500);

    const cross = await callTool<{ error: string; message: string }>(
      "add_cook_note",
      { entryId: theirs.id, note: "hello" },
      tokenA,
    );
    const unknown = await callTool<{ error: string; message: string }>(
      "add_cook_note",
      { entryId: randomUUID(), note: "hello" },
      tokenA,
    );
    expect(cross.isError).toBe(true);
    expect(cross.payload.error).toBe("not_found");
    expect(cross.payload).toEqual(unknown.payload);

    // Even with an over-long note, another kitchen's cook must answer not_found (no existence leak).
    const crossLongRate = await callTool<{ error: string; message: string }>(
      "rate_cook",
      { entryId: theirs.id, rating: 4, note: "z".repeat(501) },
      tokenA,
    );
    expect(crossLongRate.isError).toBe(true);
    expect(crossLongRate.payload).toEqual(unknown.payload);

    const crossLongNote = await callTool<{ error: string; message: string }>(
      "add_cook_note",
      { entryId: theirs.id, note: "z".repeat(501) },
      tokenA,
    );
    expect(crossLongNote.isError).toBe(true);
    expect(crossLongNote.payload).toEqual(unknown.payload);

    for (const badNote of [null, 123, "   "]) {
      const bad = await callTool<{ error: string }>(
        "add_cook_note",
        { entryId: mine.id, note: badNote },
        tokenA,
      );
      expect(bad.isError).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }
  });

  it("log_cook enforces noteUpdatedAt, heldBack boundaries, code-point limits, 5-minute future window, and cross-day reuse", async () => {
    // No note -> noteUpdatedAt null; no rating -> heldBack false.
    const plain = await callTool<{
      entry: { id: string; heldBack: boolean; rating: number | null; notes: string };
    }>("log_cook", { recipeTitle: "Plain Rice" }, tokenA);
    expect(plain.isError).toBe(false);
    expect(plain.payload.entry.heldBack).toBe(false);
    expect(plain.payload.entry.rating).toBeNull();
    expect(plain.payload.entry.notes).toBe("");
    expect((await cookRow(plain.payload.entry.id))?.noteUpdatedAt).toBeNull();

    // Rating 3 -> heldBack true; note present -> noteUpdatedAt non-null.
    const three = await callTool<{ entry: { id: string; heldBack: boolean } }>(
      "log_cook",
      { recipeTitle: "Ok Soup", rating: 3, note: "Needed acid" },
      tokenA,
    );
    expect(three.isError).toBe(false);
    expect(three.payload.entry.heldBack).toBe(true);
    expect((await cookRow(three.payload.entry.id))?.noteUpdatedAt).not.toBeNull();

    // Rating 4 -> heldBack false.
    const four = await callTool<{ entry: { heldBack: boolean } }>(
      "log_cook",
      { recipeTitle: "Good Salad", rating: 4 },
      tokenA,
    );
    expect(four.isError).toBe(false);
    expect(four.payload.entry.heldBack).toBe(false);

    // Same dish on a different kitchen day is allowed.
    const yesterdayAt = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
    const yesterday = await callTool<{ entry: { id: string } }>(
      "log_cook",
      { recipeTitle: "Plain Rice", cookedAt: yesterdayAt },
      tokenA,
    );
    expect(yesterday.isError).toBe(false);

    // 4 minutes in the future is allowed; 6 minutes in the future is refused.
    const plus4m = new Date(Date.now() + 4 * 60 * 1000).toISOString();
    const okFuture = await callTool<{ entry: { id: string } }>(
      "log_cook",
      { recipeTitle: "Almost Done Dish", cookedAt: plus4m },
      tokenA,
    );
    expect(okFuture.isError).toBe(false);

    const plus6m = new Date(Date.now() + 6 * 60 * 1000).toISOString();
    const tooFuture = await callTool<{ error: string }>(
      "log_cook",
      { recipeTitle: "Too Future Dish", cookedAt: plus6m },
      tokenA,
    );
    expect(tooFuture.isError).toBe(true);
    expect(tooFuture.payload.error).toBe("invalid_arguments");

    // Non-ISO numeric string and null cookedAt are refused.
    for (const badAt of ["12345", "", null]) {
      const res = await callTool<{ error: string }>(
        "log_cook",
        { recipeTitle: "Bad Date Dish", cookedAt: badAt },
        tokenA,
      );
      expect(res.isError, `cookedAt=${JSON.stringify(badAt)}`).toBe(true);
      expect(res.payload.error).toBe("invalid_arguments");
    }

    // Code-point length limits: 200 emoji title and 500 emoji note allowed; 201 and 501 refused.
    const emojiMax = await callTool<{ entry: { recipeTitle: string; notes: string } }>(
      "log_cook",
      { recipeTitle: "🍲".repeat(200), note: "🌶".repeat(500) },
      tokenA,
    );
    expect(emojiMax.isError).toBe(false);
    expect([...emojiMax.payload.entry.recipeTitle]).toHaveLength(200);
    expect([...emojiMax.payload.entry.notes]).toHaveLength(500);

    const emojiTooLongTitle = await callTool<{ error: string }>(
      "log_cook",
      { recipeTitle: "🍲".repeat(201) },
      tokenA,
    );
    expect(emojiTooLongTitle.isError).toBe(true);
    expect(emojiTooLongTitle.payload.error).toBe("invalid_arguments");

    const emojiTooLongNote = await callTool<{ error: string }>(
      "log_cook",
      { recipeTitle: "Short Title", note: "🌶".repeat(501) },
      tokenA,
    );
    expect(emojiTooLongNote.isError).toBe(true);
    expect(emojiTooLongNote.payload.error).toBe("invalid_arguments");
  });

  // PGlite runs one transaction at a time, so this test cannot catch a missing
  // lock: it passes with log_cook's lock deleted, and catches only a same-day
  // check made outside the transaction. The lock itself (the tablet's cook-log
  // advisory lock) is tested against real Postgres in
  // `src/lib/kitchens/races.pg.test.ts`.
  it("log_cook answers already_logged to the second of two simultaneous same-day calls (PGlite: cannot catch a missing lock)", async () => {
    const [a, b] = await Promise.all([
      callTool<{ entry?: { id: string }; error?: string; entryId?: string }>(
        "log_cook",
        { recipeTitle: "Concurrent Dal" },
        tokenA,
      ),
      callTool<{ entry?: { id: string }; error?: string; entryId?: string }>(
        "log_cook",
        { recipeTitle: "concurrent   dal" },
        tokenA,
      ),
    ]);

    const succeeded = [a, b].filter((r) => !r.isError);
    const failed = [a, b].filter((r) => r.isError);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload.error).toBe("already_logged");
    expect(failed[0]?.payload.entryId).toBe(succeeded[0]?.payload.entry?.id);

    const rows = await db
      .select()
      .from(kitchenCookLog)
      .where(eq(kitchenCookLog.kitchenId, kitchenA.id));
    expect(rows).toHaveLength(1);
  });

  it("serves all four Package 1 cook-log tools in single-kitchen mode (SOUS_SIGN_IN=off)", async () => {
    await client.exec(
      "delete from kitchen_cook_log; delete from kitchen_queue; delete from kitchen_webhook_tokens; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_user;",
    );
    await client.exec("delete from kitchens where slug <> 'home'");
    vi.stubEnv("SOUS_SIGN_IN", "off");
    resetDeploymentCheckForTests(db);

    const home = await homeKitchen(db);
    const homeToken = await mintToken(db, home.id, "home-agent-p1");

    const logged = await callTool<{ entry: { id: string } }>(
      "log_cook",
      { recipeTitle: "Home Stew" },
      homeToken,
    );
    expect(logged.isError).toBe(false);

    const unrated = await callTool<{ cooks: Array<{ id: string; recipeTitle: string }> }>(
      "list_unrated_cooks",
      {},
      homeToken,
    );
    expect(unrated.isError).toBe(false);
    expect(unrated.payload.cooks.map((c) => c.recipeTitle)).toEqual(["Home Stew"]);

    const noted = await callTool<{ entry: { notes: string } }>(
      "add_cook_note",
      { entryId: logged.payload.entry.id, note: "Great with sourdough" },
      homeToken,
    );
    expect(noted.isError).toBe(false);
    expect(noted.payload.entry.notes).toBe("Great with sourdough");

    const rated = await callTool<{ entry: { rating: number }; previousRating: number | null }>(
      "rate_cook",
      { entryId: logged.payload.entry.id, rating: 5 },
      homeToken,
    );
    expect(rated.isError).toBe(false);
    expect(rated.payload.previousRating).toBeNull();
    expect(rated.payload.entry.rating).toBe(5);
  });
});

describe("Package 2 pantry rules", () => {
  it("lists the three pantry agent tools directly after the four cook-log tools", async () => {
    const res = await mcpPost(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: { type: string };
        }>;
      };
    };
    expect(body.result.tools.slice(10, 13).map((t) => t.name)).toEqual([
      "read_pantry",
      "add_pantry_items",
      "change_pantry_items",
    ]);
    for (const tool of body.result.tools.slice(10, 13)) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("answers not_connected when the pantry hook is switched off, while still validating arguments first", async () => {
    await seedPantry(kitchenA.id, [{ heading: "Fridge", items: ["Milk"] }]);
    const previous = connected.pantry;
    connected.pantry = false;
    try {
      const read = await callTool<{ error: string; message: string }>(
        "read_pantry",
        {},
        tokenA,
      );
      expect(read.isError).toBe(true);
      expect(read.payload.error).toBe("not_connected");

      const add = await callTool<{ error: string }>(
        "add_pantry_items",
        { items: [{ text: "Eggs" }] },
        tokenA,
      );
      expect(add.isError).toBe(true);
      expect(add.payload.error).toBe("not_connected");

      const change = await callTool<{ error: string }>(
        "change_pantry_items",
        { changes: [{ line: "Milk" }] },
        tokenA,
      );
      expect(change.isError).toBe(true);
      expect(change.payload.error).toBe("not_connected");

      // Invalid arguments must still be rejected as invalid_arguments before checking hook state.
      const badAdd = await callTool<{ error: string }>(
        "add_pantry_items",
        { items: [] },
        tokenA,
      );
      expect(badAdd.isError).toBe(true);
      expect(badAdd.payload.error).toBe("invalid_arguments");

      const badChange = await callTool<{ error: string }>(
        "change_pantry_items",
        { changes: [{ line: "Milk", newText: "   " }] },
        tokenA,
      );
      expect(badChange.isError).toBe(true);
      expect(badChange.payload.error).toBe("invalid_arguments");
    } finally {
      connected.pantry = previous;
    }

    expect(await pantryLines(kitchenA.id)).toEqual(["Fridge: Milk"]);
  });

  it("read_pantry returns empty sections for a fresh kitchen and marks both Our setup and Our family as non-food", async () => {
    const empty = await callTool<{
      sections: Array<{ heading: string; food: boolean; items: string[] }>;
    }>("read_pantry", {}, tokenA);
    expect(empty.isError).toBe(false);
    expect(empty.payload.sections).toEqual([]);

    await seedPantry(kitchenA.id, [
      { heading: "Fridge", items: ["Milk"] },
      { heading: "Our setup", items: ["Cast iron"] },
      { heading: "Our family notes", items: ["No peanuts"] },
    ]);

    const filled = await callTool<{
      sections: Array<{ heading: string; food: boolean; items: string[] }>;
    }>("read_pantry", {}, tokenA);
    expect(filled.isError).toBe(false);
    expect(filled.payload.sections).toEqual([
      { heading: "Fridge", food: true, items: ["Milk"] },
      { heading: "Our setup", food: false, items: ["Cast iron"] },
      { heading: "Our family notes", food: false, items: ["No peanuts"] },
    ]);
  });

  it("add_pantry_items trims, ignores non-food lines for dedup, handles all-skipped calls, enforces code-point limits and 50-item max", async () => {
    await seedPantry(kitchenA.id, [
      { heading: "Fridge", items: ["Milk"] },
      { heading: "Our setup", items: ["Salt cellar"] },
      { heading: "Our family", items: ["Peanuts"] },
    ]);
    await seedPantry(kitchenB.id, [{ heading: "Fridge", items: ["Butter"] }]);

    // Trimming, case-insensitive dedup, and non-food lines NOT blocking food adds.
    const added = await callTool<{ added: number; skipped: string[] }>(
      "add_pantry_items",
      {
        kitchenId: kitchenB.id,
        items: [
          { text: "  MILK  ", section: "  Fridge  " },
          { text: "  Peanuts  ", section: "Our family" },
          { text: "  Salt cellar  ", section: "Our setup" },
          { text: "  peanuts  " },
        ],
      },
      tokenA,
    );
    expect(added.isError).toBe(false);
    expect(added.payload).toEqual({
      added: 2,
      skipped: ["MILK", "peanuts"],
    });
    expect(await pantryLines(kitchenA.id)).toEqual([
      "Fridge: Milk",
      "Fridge: Peanuts",
      "Fridge: Salt cellar",
      "Our setup: Salt cellar",
      "Our family: Peanuts",
    ]);
    expect(await pantryLines(kitchenB.id)).toEqual(["Fridge: Butter"]);

    // All items already present -> added 0, all in skipped in call order.
    const allSkipped = await callTool<{ added: number; skipped: string[] }>(
      "add_pantry_items",
      {
        items: [{ text: "  milk " }, { text: "PEANUTS" }],
      },
      tokenA,
    );
    expect(allSkipped.isError).toBe(false);
    expect(allSkipped.payload).toEqual({
      added: 0,
      skipped: ["milk", "PEANUTS"],
    });

    // Code-point boundaries: 200-emoji text and 100-emoji section allowed; 201 and 101 rejected.
    const emojiOk = await callTool<{ added: number; skipped: string[] }>(
      "add_pantry_items",
      {
        items: [{ text: "🥑".repeat(200), section: "🧊".repeat(100) }],
      },
      tokenA,
    );
    expect(emojiOk.isError).toBe(false);
    expect(emojiOk.payload).toEqual({ added: 1, skipped: [] });

    for (const badArgs of [
      { items: [{ text: "🥑".repeat(201) }] },
      { items: [{ text: "Valid", section: "🧊".repeat(101) }] },
      { items: [{ text: "Valid", section: "   " }] },
      { items: [{ text: "Valid", section: null }] },
      { items: [{ text: "Valid", section: 42 }] },
      { items: [null] },
      { items: [[]] },
      { items: "not-an-array" },
    ]) {
      const bad = await callTool<{ error: string }>(
        "add_pantry_items",
        badArgs,
        tokenA,
      );
      expect(bad.isError, JSON.stringify(badArgs)).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }

    // Exactly 50 items is accepted (on a fresh kitchen B pantry -> creates default sections too).
    const fifty = await callTool<{ added: number; skipped: string[] }>(
      "add_pantry_items",
      {
        items: Array.from({ length: 50 }, (_, i) => ({
          text: `Batch item ${i}`,
        })),
      },
      tokenA,
    );
    expect(fifty.isError).toBe(false);
    expect(fifty.payload).toEqual({ added: 50, skipped: [] });
  });

  it("change_pantry_items consumes each line at most once, uses section hints, protects non-food sections, and enforces limits", async () => {
    await seedPantry(kitchenA.id, [
      { heading: "Fridge", items: ["2 avocados", "2 avocados", "Milk"] },
      { heading: "Pantry", items: ["Milk", "Rice"] },
      { heading: "Our family", items: ["Rice"] },
    ]);
    await seedPantry(kitchenB.id, [{ heading: "Fridge", items: ["Rice"] }]);

    const res = await callTool<{ updated: number; notFound: string[] }>(
      "change_pantry_items",
      {
        kitchenId: kitchenB.id,
        changes: [
          { line: "  2 AVOCADOS  ", newText: "  1 avocado  " },
          { line: "2 avocados" },
          { line: "2 avocados" },
          { line: "milk", section: "  Pantry  " },
          { line: "Rice", section: "Our family" },
          { line: "  RICE  " },
        ],
      },
      tokenA,
    );
    expect(res.isError).toBe(false);
    // First two "2 avocados" match the two Fridge lines; third is notFound.
    // "milk" with section "Pantry" removes Pantry's Milk, leaving Fridge's Milk.
    // First "Rice" (even with non-food section hint) matches Pantry's Rice; second "RICE" cannot match Our family's Rice -> notFound.
    expect(res.payload).toEqual({
      updated: 4,
      notFound: ["2 avocados", "RICE"],
    });
    expect(await pantryLines(kitchenA.id)).toEqual([
      "Fridge: 1 avocado",
      "Fridge: Milk",
      "Our family: Rice",
    ]);
    expect(await pantryLines(kitchenB.id)).toEqual(["Fridge: Rice"]);

    // When nothing matches, returns updated: 0 and all trimmed lines in call order.
    const none = await callTool<{ updated: number; notFound: string[] }>(
      "change_pantry_items",
      {
        changes: [{ line: "  Rice  " }, { line: "  Saffron " }],
      },
      tokenA,
    );
    expect(none.isError).toBe(false);
    expect(none.payload).toEqual({
      updated: 0,
      notFound: ["Rice", "Saffron"],
    });

    // Code-point boundaries: 200-emoji line/newText and 100-emoji section allowed; 201/101 rejected.
    const emojiLine = "🥑".repeat(200);
    const emojiNew = "🍅".repeat(200);
    await seedPantry(kitchenA.id, [{ heading: "Extra", items: [emojiLine] }]);
    const emojiChange = await callTool<{ updated: number; notFound: string[] }>(
      "change_pantry_items",
      {
        changes: [
          { line: emojiLine, newText: emojiNew, section: "🧊".repeat(100) },
        ],
      },
      tokenA,
    );
    expect(emojiChange.isError).toBe(false);
    expect(emojiChange.payload).toEqual({ updated: 1, notFound: [] });

    for (const badArgs of [
      { changes: [{ line: "🥑".repeat(201) }] },
      { changes: [{ line: "Milk", newText: "🍅".repeat(201) }] },
      { changes: [{ line: "Milk", newText: null }] },
      { changes: [{ line: "Milk", newText: 123 }] },
      { changes: [{ line: "Milk", section: "🧊".repeat(101) }] },
      { changes: [{ line: "Milk", section: "   " }] },
      { changes: [{ line: "Milk", section: null }] },
      { changes: [{ line: "Milk", section: 99 }] },
      { changes: [null] },
      { changes: ["Milk"] },
      { changes: "Milk" },
      {},
    ]) {
      const bad = await callTool<{ error: string }>(
        "change_pantry_items",
        badArgs,
        tokenA,
      );
      expect(bad.isError, JSON.stringify(badArgs)).toBe(true);
      expect(bad.payload.error).toBe("invalid_arguments");
    }

    // Exactly 50 changes is accepted.
    const fiftyChanges = await callTool<{ updated: number; notFound: string[] }>(
      "change_pantry_items",
      {
        changes: Array.from({ length: 50 }, (_, i) => ({
          line: `Missing ${i}`,
        })),
      },
      tokenA,
    );
    expect(fiftyChanges.isError).toBe(false);
    expect(fiftyChanges.payload.updated).toBe(0);
    expect(fiftyChanges.payload.notFound).toHaveLength(50);
  });

  it("serves all three Package 2 pantry tools in single-kitchen mode (SOUS_SIGN_IN=off)", async () => {
    await client.exec(
      "delete from kitchen_pantry_items; delete from kitchen_pantry_sections; delete from kitchen_cook_log; delete from kitchen_queue; delete from kitchen_webhook_tokens; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_user;",
    );
    await client.exec("delete from kitchens where slug <> 'home'");
    vi.stubEnv("SOUS_SIGN_IN", "off");
    resetDeploymentCheckForTests(db);

    const home = await homeKitchen(db);
    const homeToken = await mintToken(db, home.id, "home-agent-p2");

    const add = await callTool<{ added: number; skipped: string[] }>(
      "add_pantry_items",
      { items: [{ text: "2 carrots", section: "Fridge" }] },
      homeToken,
    );
    expect(add.isError).toBe(false);
    expect(add.payload).toEqual({ added: 1, skipped: [] });

    const read = await callTool<{
      sections: Array<{ heading: string; food: boolean; items: string[] }>;
    }>("read_pantry", {}, homeToken);
    expect(read.isError).toBe(false);
    expect(
      read.payload.sections.find((s) => s.heading === "Fridge")?.items,
    ).toEqual(["2 carrots"]);

    const change = await callTool<{ updated: number; notFound: string[] }>(
      "change_pantry_items",
      { changes: [{ line: "2 carrots", newText: "1 carrot" }] },
      homeToken,
    );
    expect(change.isError).toBe(false);
    expect(change.payload).toEqual({ updated: 1, notFound: [] });

    const readAfter = await callTool<{
      sections: Array<{ heading: string; food: boolean; items: string[] }>;
    }>("read_pantry", {}, homeToken);
    expect(
      readAfter.payload.sections.find((s) => s.heading === "Fridge")?.items,
    ).toEqual(["1 carrot"]);
  });
});

describe("Package 3 shopping list and ideas rules", () => {
  it("lists the seven shopping-list and ideas agent tools directly after the pantry tools", async () => {
    const res = await mcpPost(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: { type: string };
        }>;
      };
    };
    expect(body.result.tools.slice(13, 20).map((t) => t.name)).toEqual([
      "read_shopping_list",
      "add_shopping_items",
      "remove_shopping_item",
      "clear_shopping_list",
      "read_ideas",
      "add_idea",
      "remove_idea",
    ]);
    for (const tool of body.result.tools.slice(13, 20)) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("answers not_connected when shopping-list or ideas hooks are switched off, while validating arguments first", async () => {
    await db
      .insert(kitchenShoppingList)
      .values([{ kitchenId: kitchenA.id, line: "Milk" }]);
    await db
      .insert(kitchenIdeas)
      .values([{ kitchenId: kitchenA.id, line: "Ramen" }]);

    const prevShopping = connected["shopping-list"];
    const prevIdeas = connected.ideas;
    connected["shopping-list"] = false;
    connected.ideas = false;
    try {
      for (const [name, args] of [
        ["read_shopping_list", {}],
        ["add_shopping_items", { items: [{ item: "Eggs" }] }],
        ["remove_shopping_item", { item: "Milk" }],
        ["clear_shopping_list", { confirm: true }],
        ["read_ideas", {}],
        ["add_idea", { text: "Tacos" }],
        ["remove_idea", { text: "Ramen" }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await callTool<{ error: string }>(name, args, tokenA);
        expect(res.isError, name).toBe(true);
        expect(res.payload.error, name).toBe("not_connected");
      }

      // Invalid arguments must still fail with invalid_arguments before checking hook switches.
      for (const [name, args] of [
        ["add_shopping_items", { items: [] }],
        ["remove_shopping_item", { item: "  " }],
        ["clear_shopping_list", { confirm: false }],
        ["add_idea", { text: "  " }],
        ["remove_idea", { text: "" }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await callTool<{ error: string }>(name, args, tokenA);
        expect(res.isError, name).toBe(true);
        expect(res.payload.error, name).toBe("invalid_arguments");
      }
    } finally {
      connected["shopping-list"] = prevShopping;
      connected.ideas = prevIdeas;
    }

    expect(await shoppingLines(kitchenA.id)).toEqual(["Milk"]);
    expect(await ideaLines(kitchenA.id)).toEqual(["Ramen"]);
  });

  it("shopping list tools strip bullets before checks, omit key/aisle on read, enforce code-point and list limits, and ignore kitchenId", async () => {
    // Empty list reads as [] and clears as 0.
    const emptyRead = await callTool<{ items: unknown[] }>(
      "read_shopping_list",
      {},
      tokenA,
    );
    expect(emptyRead.isError).toBe(false);
    expect(emptyRead.payload).toEqual({ items: [] });

    const emptyClear = await callTool<{ cleared: number }>(
      "clear_shopping_list",
      { confirm: true, kitchenId: kitchenB.id },
      tokenA,
    );
    expect(emptyClear.isError).toBe(false);
    expect(emptyClear.payload).toEqual({ cleared: 0 });

    await db
      .insert(kitchenShoppingList)
      .values([{ kitchenId: kitchenB.id, line: "B's Milk" }]);

    // Bullet stripping across glyphs, null/blank forRecipe, code-point 200 limits, and in-batch dedup.
    const emoji200 = "🍋".repeat(200);
    const for200 = "🍲".repeat(200);
    const added = await callTool<{ added: string[] }>(
      "add_shopping_items",
      {
        kitchenId: kitchenB.id,
        items: [
          { item: "•  Lemons (2)", forRecipe: "  " },
          { item: "* lemons", forRecipe: null },
          { item: `- ${emoji200}`, forRecipe: for200 },
        ],
      },
      tokenA,
    );
    expect(added.isError).toBe(false);
    expect(added.payload.added).toEqual([
      "Lemons (2)",
      `${emoji200} — ${for200}`,
    ]);

    // read_shopping_list returns only { raw, item, forRecipe } (no key or aisle).
    const read = await callTool<{ items: Array<Record<string, unknown>> }>(
      "read_shopping_list",
      {},
      tokenA,
    );
    expect(read.isError).toBe(false);
    expect(read.payload.items).toHaveLength(2);
    expect(Object.keys(read.payload.items[0]!).sort()).toEqual([
      "forRecipe",
      "item",
      "raw",
    ]);

    // remove_shopping_item accepts 200-code-point item and ignores kitchenId.
    const remEmoji = await callTool<{ removed: boolean }>(
      "remove_shopping_item",
      { item: emoji200, kitchenId: kitchenB.id },
      tokenA,
    );
    expect(remEmoji.isError).toBe(false);
    expect(remEmoji.payload).toEqual({ removed: true });

    // Validation edge cases: bullet-only item, over-200 code points, bad forRecipe type, non-object entries, bad confirm.
    for (const [name, args] of [
      ["add_shopping_items", { items: [{ item: "-   " }] }],
      ["add_shopping_items", { items: [{ item: "•" }] }],
      ["add_shopping_items", { items: [{ item: "🍋".repeat(201) }] }],
      [
        "add_shopping_items",
        { items: [{ item: "Ok", forRecipe: "🍲".repeat(201) }] },
      ],
      ["add_shopping_items", { items: [{ item: "Ok", forRecipe: 42 }] }],
      ["add_shopping_items", { items: ["Milk"] }],
      ["add_shopping_items", { items: [null] }],
      ["add_shopping_items", {}],
      ["remove_shopping_item", { item: "🍋".repeat(201) }],
      ["remove_shopping_item", { item: 123 }],
      ["clear_shopping_list", { confirm: 1 }],
      ["clear_shopping_list", { confirm: null }],
    ] as Array<[string, Record<string, unknown>]>) {
      const bad = await callTool<{ error: string }>(name, args, tokenA);
      expect(bad.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(
        true,
      );
      expect(bad.payload.error).toBe("invalid_arguments");
    }

    // 50 items boundary is accepted.
    const fifty = await callTool<{ added: string[] }>(
      "add_shopping_items",
      {
        items: Array.from({ length: 50 }, (_, i) => ({ item: `Item ${i}` })),
      },
      tokenA,
    );
    expect(fifty.isError).toBe(false);
    expect(fifty.payload.added).toHaveLength(50);

    // Kitchen B stays untouched.
    expect(await shoppingLines(kitchenB.id)).toEqual(["B's Milk"]);
  });

  it("ideas tools drop blank lines on read, remove only the first duplicate by position, enforce 500-code-point limits, and ignore kitchenId", async () => {
    const empty = await callTool<{ ideas: string[] }>("read_ideas", {}, tokenA);
    expect(empty.isError).toBe(false);
    expect(empty.payload).toEqual({ ideas: [] });

    await db.insert(kitchenIdeas).values([
      { kitchenId: kitchenA.id, line: "   " },
      { kitchenId: kitchenA.id, line: "  First Idea  \n\n  " },
      { kitchenId: kitchenA.id, line: "Duplicate Cake" },
      { kitchenId: kitchenA.id, line: "Middle Idea" },
      { kitchenId: kitchenA.id, line: "duplicate cake" },
      { kitchenId: kitchenB.id, line: "Duplicate Cake" },
    ]);

    const read = await callTool<{ ideas: string[] }>("read_ideas", {}, tokenA);
    expect(read.isError).toBe(false);
    expect(read.payload.ideas).toEqual([
      "First Idea",
      "Duplicate Cake",
      "Middle Idea",
      "duplicate cake",
    ]);

    // remove_idea removes only the first matching position and ignores kitchenId.
    const rem1 = await callTool<{ removed: boolean }>(
      "remove_idea",
      { text: "  DUPLICATE CAKE  ", kitchenId: kitchenB.id },
      tokenA,
    );
    expect(rem1.isError).toBe(false);
    expect(rem1.payload).toEqual({ removed: true });
    expect(await ideaLines(kitchenA.id)).toEqual([
      "   ",
      "  First Idea  \n\n  ",
      "Middle Idea",
      "duplicate cake",
    ]);
    expect(await ideaLines(kitchenB.id)).toEqual(["Duplicate Cake"]);

    // 500-code-point emoji boundary accepted for add_idea and remove_idea; 501 rejected.
    const emoji500 = "🍰".repeat(500);
    const addedEmoji = await callTool<{ added: boolean }>(
      "add_idea",
      { text: emoji500, kitchenId: kitchenB.id },
      tokenA,
    );
    expect(addedEmoji.isError).toBe(false);
    expect(addedEmoji.payload).toEqual({ added: true });

    const dupEmoji = await callTool<{ added: boolean }>(
      "add_idea",
      { text: ` ${emoji500} ` },
      tokenA,
    );
    expect(dupEmoji.isError).toBe(false);
    expect(dupEmoji.payload).toEqual({ added: false });

    const remEmoji = await callTool<{ removed: boolean }>(
      "remove_idea",
      { text: emoji500 },
      tokenA,
    );
    expect(remEmoji.isError).toBe(false);
    expect(remEmoji.payload).toEqual({ removed: true });

    for (const [name, args] of [
      ["add_idea", { text: "🍰".repeat(501) }],
      ["add_idea", { text: 42 }],
      ["add_idea", { text: null }],
      ["remove_idea", { text: "🍰".repeat(501) }],
      ["remove_idea", { text: "   " }],
      ["remove_idea", {}],
      ["remove_idea", { text: 99 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const bad = await callTool<{ error: string }>(name, args, tokenA);
      expect(bad.isError, `${name} ${JSON.stringify(args).slice(0, 60)}`).toBe(
        true,
      );
      expect(bad.payload.error).toBe("invalid_arguments");
    }

    expect(await ideaLines(kitchenB.id)).toEqual(["Duplicate Cake"]);
  });

  it("serves all seven Package 3 shopping-list and ideas tools in single-kitchen mode (SOUS_SIGN_IN=off)", async () => {
    await client.exec(
      "delete from kitchen_shopping_list; delete from kitchen_ideas; delete from kitchen_cook_log; delete from kitchen_queue; delete from kitchen_webhook_tokens; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_user;",
    );
    await client.exec("delete from kitchens where slug <> 'home'");
    vi.stubEnv("SOUS_SIGN_IN", "off");
    resetDeploymentCheckForTests(db);

    const home = await homeKitchen(db);
    const homeToken = await mintToken(db, home.id, "home-agent-p3");

    const addedShop = await callTool<{ added: string[] }>(
      "add_shopping_items",
      { items: [{ item: "Garlic", forRecipe: "Soup" }, { item: "Butter" }] },
      homeToken,
    );
    expect(addedShop.isError).toBe(false);
    expect(addedShop.payload.added).toEqual(["Garlic — Soup", "Butter"]);

    const readShop = await callTool<{
      items: Array<{ raw: string; item: string; forRecipe: string | null }>;
    }>("read_shopping_list", {}, homeToken);
    expect(readShop.isError).toBe(false);
    expect(readShop.payload.items).toEqual([
      { raw: "Garlic — Soup", item: "Garlic", forRecipe: "Soup" },
      { raw: "Butter", item: "Butter", forRecipe: null },
    ]);

    const remShop = await callTool<{ removed: boolean }>(
      "remove_shopping_item",
      { item: "garlic" },
      homeToken,
    );
    expect(remShop.isError).toBe(false);
    expect(remShop.payload).toEqual({ removed: true });

    const clearShop = await callTool<{ cleared: number }>(
      "clear_shopping_list",
      { confirm: true },
      homeToken,
    );
    expect(clearShop.isError).toBe(false);
    expect(clearShop.payload).toEqual({ cleared: 1 });

    const addIdea = await callTool<{ added: boolean }>(
      "add_idea",
      { text: "Miso Soup" },
      homeToken,
    );
    expect(addIdea.isError).toBe(false);
    expect(addIdea.payload).toEqual({ added: true });

    const readIdeas = await callTool<{ ideas: string[] }>(
      "read_ideas",
      {},
      homeToken,
    );
    expect(readIdeas.isError).toBe(false);
    expect(readIdeas.payload).toEqual({ ideas: ["Miso Soup"] });

    const remIdea = await callTool<{ removed: boolean }>(
      "remove_idea",
      { text: "miso soup" },
      homeToken,
    );
    expect(remIdea.isError).toBe(false);
    expect(remIdea.payload).toEqual({ removed: true });
  });
});

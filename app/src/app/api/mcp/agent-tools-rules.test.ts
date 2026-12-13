/**
 * Additional rule-pinning tests for the kitchen agent's MCP tools that are
 * not already covered by `agent-tools.test.ts`. Calls the real route handler
 * against a real migrated PGlite database.
 */

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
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
import { db, kitchenCookLog } from "@/lib/db";
import {
  homeKitchen,
  mintToken,
  seedKitchen,
  type KitchenRow,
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

  it("log_cook serializes concurrent same-day calls so only one row is inserted", async () => {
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

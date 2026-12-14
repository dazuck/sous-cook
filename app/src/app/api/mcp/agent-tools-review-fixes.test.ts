/**
 * The kitchen agent's tools after the Dec 13 review: how `log_cook` reads a
 * date or a time, a line break in an idea, a bullet on a shopping item to
 * remove, and a NUL character in any argument. Calls the real route handler
 * against a real migrated PGlite database.
 *
 * The kitchen here is in New York and the server's own clock zone is UTC, as
 * on the host, so a date read in the server's zone lands on a different
 * kitchen day than the one the agent meant. Both are set before any module
 * loads (the kitchen's zone is read once, at import) and put back after.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";

const saved = vi.hoisted(() => {
  const before = {
    tz: process.env.TZ,
    kitchenTz: process.env.NEXT_PUBLIC_KITCHEN_TZ,
  };
  process.env.TZ = "UTC";
  process.env.NEXT_PUBLIC_KITCHEN_TZ = "America/New_York";
  return before;
});

vi.mock("@/lib/db", async () =>
  (await import("../../../lib/__tests__/test-db")).mockDbModule(),
);

import * as dbModule from "@/lib/db";
import { db, kitchenCookLog, kitchenIdeas, kitchenShoppingList } from "@/lib/db";
import { mintToken, seedKitchen, type KitchenRow } from "@/lib/__tests__/kitchens";
import { stubSignInEnv } from "@/lib/__tests__/test-auth";
import { resetDeploymentCheckForTests } from "@/lib/kitchens/deployment";
import { resetWebhookRateLimitsForTests } from "@/lib/kitchens/webhook-rate-limit";
import { POST as mcpPost } from "./route";

const client = (dbModule as unknown as { client: PGlite }).client;

/** Sunday Dec 13, 2026, 8:30 pm in New York: already Monday the 14th in UTC. */
const NOW = new Date("2026-12-14T01:30:00.000Z");

let kitchenA: KitchenRow;
let tokenA: string;
let rpcId = 9000;

interface ToolAnswer<T> {
  status: number;
  isError: boolean;
  payload: T;
}

async function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer<T>> {
  rpcId += 1;
  const res = await mcpPost(
    new Request("http://localhost:3000/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  if (res.status !== 200) {
    return { status: res.status, isError: true, payload: {} as T };
  }
  const body = (await res.json()) as {
    result?: { isError?: boolean; content: Array<{ type: string; text: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "{}";
  return {
    status: res.status,
    isError: body.result?.isError === true,
    payload: JSON.parse(text) as T,
  };
}

interface LoggedEntry {
  entry: { id: string; cookedDay: string; timestampText: string };
}

async function storedCookedAt(id: string): Promise<string> {
  const [row] = await db
    .select({ cookedAt: kitchenCookLog.cookedAt })
    .from(kitchenCookLog)
    .where(eq(kitchenCookLog.id, id))
    .limit(1);
  if (!row) throw new Error(`no cook log row ${id}`);
  return row.cookedAt.toISOString();
}

async function cookCount(): Promise<number> {
  const rows = await db
    .select({ id: kitchenCookLog.id })
    .from(kitchenCookLog)
    .where(eq(kitchenCookLog.kitchenId, kitchenA.id));
  return rows.length;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  stubSignInEnv();
  resetDeploymentCheckForTests(db);
  resetWebhookRateLimitsForTests();
  await client.exec(
    "delete from kitchen_shopping_list; delete from kitchen_ideas; delete from kitchen_pantry_items; delete from kitchen_pantry_sections; delete from kitchen_cook_log; delete from kitchen_queue; delete from kitchen_webhook_tokens; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_user;",
  );
  await client.exec("delete from kitchens where slug <> 'home'");
  kitchenA = (await seedKitchen(db, { slug: "kitchen-ny", name: "Kitchen NY" })).kitchen;
  tokenA = await mintToken(db, kitchenA.id, "agent-review-fixes");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetWebhookRateLimitsForTests();
});

afterAll(() => {
  if (saved.tz === undefined) delete process.env.TZ;
  else process.env.TZ = saved.tz;
  if (saved.kitchenTz === undefined) delete process.env.NEXT_PUBLIC_KITCHEN_TZ;
  else process.env.NEXT_PUBLIC_KITCHEN_TZ = saved.kitchenTz;
});

describe("log_cook reads cookedAt in the kitchen's day", () => {
  it("reads a date alone as that kitchen day, stored at the kitchen's noon", async () => {
    const res = await callTool<LoggedEntry>("log_cook", {
      recipeTitle: "Shakshuka",
      cookedAt: "2026-12-12",
    });
    expect(res.isError, JSON.stringify(res.payload)).toBe(false);
    expect(res.payload.entry.cookedDay).toBe("2026-12-12");
    expect(res.payload.entry.timestampText).toBe("2026-12-12 12:00");
    // Noon in New York in December is 17:00 UTC.
    expect(await storedCookedAt(res.payload.entry.id)).toBe("2026-12-12T17:00:00.000Z");
  });

  it("reads today's date alone as now, even when the server's date has already turned", async () => {
    const res = await callTool<LoggedEntry>("log_cook", {
      recipeTitle: "Dal",
      cookedAt: "2026-12-13",
    });
    expect(res.isError, JSON.stringify(res.payload)).toBe(false);
    expect(res.payload.entry.cookedDay).toBe("2026-12-13");
    expect(res.payload.entry.timestampText).toBe("2026-12-13 20:30");
    expect(await storedCookedAt(res.payload.entry.id)).toBe(NOW.toISOString());
  });

  it("refuses tomorrow's date alone, though the server's clock already reads tomorrow", async () => {
    const res = await callTool<{ error: string }>("log_cook", {
      recipeTitle: "Tomorrow's Stew",
      cookedAt: "2026-12-14",
    });
    expect(res.status).toBe(200);
    expect(res.isError).toBe(true);
    expect(res.payload.error).toBe("invalid_arguments");
    expect(await cookCount()).toBe(0);
  });

  it("reads a date-time with no offset in the kitchen's zone, not the server's", async () => {
    for (const cookedAt of ["2026-12-12T19:00", "2026-12-12 19:00:00", "2026-12-12t19:00:00.000"]) {
      await client.exec("delete from kitchen_cook_log");
      const res = await callTool<LoggedEntry>("log_cook", { recipeTitle: "Tacos", cookedAt });
      expect(res.isError, `${cookedAt}: ${JSON.stringify(res.payload)}`).toBe(false);
      expect(res.payload.entry.cookedDay, cookedAt).toBe("2026-12-12");
      expect(res.payload.entry.timestampText, cookedAt).toBe("2026-12-12 19:00");
      expect(await storedCookedAt(res.payload.entry.id), cookedAt).toBe("2026-12-13T00:00:00.000Z");
    }
  });

  it("reads a date-time in the summer by the kitchen's summer offset", async () => {
    const res = await callTool<LoggedEntry>("log_cook", {
      recipeTitle: "Corn Salad",
      cookedAt: "2026-07-04T18:30",
    });
    expect(res.isError, JSON.stringify(res.payload)).toBe(false);
    expect(res.payload.entry.timestampText).toBe("2026-07-04 18:30");
    expect(await storedCookedAt(res.payload.entry.id)).toBe("2026-07-04T22:30:00.000Z");
  });

  it("takes a date-time with Z or an offset as that instant", async () => {
    const cases: Array<[string, string, string]> = [
      ["2026-12-12T23:30:00Z", "2026-12-12T23:30:00.000Z", "2026-12-12 18:30"],
      ["2026-12-12T18:30:00-05:00", "2026-12-12T23:30:00.000Z", "2026-12-12 18:30"],
      ["2026-12-12T23:30:00+0000", "2026-12-12T23:30:00.000Z", "2026-12-12 18:30"],
      ["2026-12-13T01:15:00+01:00", "2026-12-13T00:15:00.000Z", "2026-12-12 19:15"],
    ];
    for (const [cookedAt, instant, timestampText] of cases) {
      await client.exec("delete from kitchen_cook_log");
      const res = await callTool<LoggedEntry>("log_cook", { recipeTitle: "Ramen", cookedAt });
      expect(res.isError, `${cookedAt}: ${JSON.stringify(res.payload)}`).toBe(false);
      expect(res.payload.entry.timestampText, cookedAt).toBe(timestampText);
      expect(await storedCookedAt(res.payload.entry.id), cookedAt).toBe(instant);
    }
  });

  it("accepts real calendar dates at the edges: a leap day and the first day of 2000", async () => {
    for (const cookedAt of ["2024-02-29", "2000-01-01", "2000-01-01T00:00:00-05:00"]) {
      await client.exec("delete from kitchen_cook_log");
      const res = await callTool<LoggedEntry>("log_cook", { recipeTitle: "Bread", cookedAt });
      expect(res.isError, `${cookedAt}: ${JSON.stringify(res.payload)}`).toBe(false);
      expect(res.payload.entry.cookedDay, cookedAt).toBe(cookedAt.slice(0, 10));
    }
  });

  it("refuses a date or time that would roll over into another one", async () => {
    for (const cookedAt of [
      "2026-02-31",
      "2026-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-12-00",
      "2026-04-31T12:00:00Z",
      "2026-12-12T24:00",
      "2026-12-12T19:60",
      "2026-12-12T19:00:60Z",
      "2026-12-12T19:00:00+24:00",
      "2026-12-12T19:00:00-05:60",
    ]) {
      const res = await callTool<{ error: string }>("log_cook", { recipeTitle: "Rollover Pie", cookedAt });
      expect(res.status, cookedAt).toBe(200);
      expect(res.isError, cookedAt).toBe(true);
      expect(res.payload.error, cookedAt).toBe("invalid_arguments");
    }
    expect(await cookCount()).toBe(0);
  });

  it("refuses a year before 2000", async () => {
    for (const cookedAt of ["1999-12-31", "0000-01-01", "0999-06-01T12:00:00Z", "1999-12-31T23:59:59-05:00"]) {
      const res = await callTool<{ error: string }>("log_cook", { recipeTitle: "Old Soup", cookedAt });
      expect(res.status, cookedAt).toBe(200);
      expect(res.isError, cookedAt).toBe(true);
      expect(res.payload.error, cookedAt).toBe("invalid_arguments");
    }
    expect(await cookCount()).toBe(0);
  });

  it("finds a same-day duplicate by the kitchen day a date alone names", async () => {
    const first = await callTool<LoggedEntry>("log_cook", {
      recipeTitle: "Pho",
      cookedAt: "2026-12-12T19:30:00-05:00",
    });
    expect(first.isError).toBe(false);
    const again = await callTool<{ error: string; entryId: string }>("log_cook", {
      recipeTitle: "pho",
      cookedAt: "2026-12-12",
    });
    expect(again.isError).toBe(true);
    expect(again.payload.error).toBe("already_logged");
    expect(again.payload.entryId).toBe(first.payload.entry.id);
  });
});

describe("an idea is one line", () => {
  async function ideaLines(): Promise<string[]> {
    const rows = await db
      .select({ line: kitchenIdeas.line })
      .from(kitchenIdeas)
      .where(eq(kitchenIdeas.kitchenId, kitchenA.id))
      .orderBy(asc(kitchenIdeas.position));
    return rows.map((r) => r.line);
  }

  it("add_idea refuses a line break of any kind and stores nothing", async () => {
    for (const text of ["Lemon tart\nFig jam", "Lemon tart\r\nFig jam", "Lemon tart\rFig jam", "Lemon tart Fig jam"]) {
      const res = await callTool<{ error: string }>("add_idea", { text });
      expect(res.status, JSON.stringify(text)).toBe(200);
      expect(res.isError, JSON.stringify(text)).toBe(true);
      expect(res.payload.error, JSON.stringify(text)).toBe("invalid_arguments");
    }
    expect(await ideaLines()).toEqual([]);
  });

  it("add_idea still takes surrounding space and trims it", async () => {
    const res = await callTool<{ added: boolean }>("add_idea", { text: "  Lemon tart \n" });
    expect(res.isError).toBe(false);
    expect(res.payload.added).toBe(true);
    expect(await ideaLines()).toEqual(["Lemon tart"]);
  });

  it("remove_idea refuses a line break too", async () => {
    await callTool("add_idea", { text: "Lemon tart" });
    const res = await callTool<{ error: string }>("remove_idea", { text: "Lemon tart\nFig jam" });
    expect(res.isError).toBe(true);
    expect(res.payload.error).toBe("invalid_arguments");
    expect(await ideaLines()).toEqual(["Lemon tart"]);
  });
});

describe("remove_shopping_item strips a leading bullet as the tablet does", () => {
  async function shoppingLines(): Promise<string[]> {
    const rows = await db
      .select({ line: kitchenShoppingList.line })
      .from(kitchenShoppingList)
      .where(eq(kitchenShoppingList.kitchenId, kitchenA.id))
      .orderBy(asc(kitchenShoppingList.position));
    return rows.map((r) => r.line);
  }

  it("removes an item named with a bullet and no space", async () => {
    for (const item of ["-Lemons", "•Lemons", "*Lemons", "  ‣ Lemons "]) {
      await client.exec("delete from kitchen_shopping_list");
      const added = await callTool("add_shopping_items", { items: [{ item: "Lemons" }] });
      expect(added.isError).toBe(false);
      const res = await callTool<{ removed: boolean }>("remove_shopping_item", { item });
      expect(res.isError, item).toBe(false);
      expect(res.payload.removed, item).toBe(true);
      expect(await shoppingLines(), item).toEqual([]);
    }
  });

  it("refuses an item that is only a bullet", async () => {
    const res = await callTool<{ error: string }>("remove_shopping_item", { item: " - " });
    expect(res.isError).toBe(true);
    expect(res.payload.error).toBe("invalid_arguments");
  });
});

describe("a NUL character in any argument", () => {
  it("is refused with invalid_arguments before anything is written", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["log_cook", { recipeTitle: "Dal\u0000" }],
      ["log_cook", { recipeTitle: "Dal", note: "a\u0000b" }],
      ["add_idea", { text: "Fig\u0000jam" }],
      ["add_shopping_items", { items: [{ item: "Lemons", forRecipe: "Tart\u0000" }] }],
      ["add_pantry_items", { items: [{ text: "Rice\u0000" }] }],
    ];
    for (const [name, args] of calls) {
      const res = await callTool<{ error: string }>(name, args);
      expect(res.status, `${name} ${JSON.stringify(args)}`).toBe(200);
      expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(res.payload.error, `${name} ${JSON.stringify(args)}`).toBe("invalid_arguments");
    }
    expect(await cookCount()).toBe(0);
  });

  it("leaves an unknown tool answering Unknown tool", async () => {
    rpcId += 1;
    const res = await mcpPost(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId,
          method: "tools/call",
          params: { name: "no_such_tool", arguments: { text: "a\u0000b" } },
        }),
      }),
    );
    const body = (await res.json()) as { error?: { message: string } };
    expect(body.error?.message).toMatch(/Unknown tool/);
  });
});

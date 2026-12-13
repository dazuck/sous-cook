import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", async () =>
  (await import("../../lib/__tests__/test-db")).mockDbModule(),
);

import * as dbModule from "@/lib/db";
import { db, docRecipes, kitchenGoogleDocLinks } from "@/lib/db";
import { resetGoogleDocsTokenCacheForTests } from "@/lib/google-docs";
import { callerFor, seedKitchen } from "@/lib/__tests__/kitchens";
import {
  GOOGLE_DOCS_OAUTH_COOKIE,
  handleGoogleDocsCallback,
  handleGoogleDocsConnect,
} from "@/lib/kitchens/google-docs-oauth";
import { decryptToken, encryptToken } from "@/lib/kitchens/token-crypto";
import { syncRecipesFromDoc } from "@/lib/recipe-sync";

const client = (dbModule as unknown as { client: PGlite }).client;

const TEST_SECRET = "test-google-docs-token-secret-32-bytes";
const ORIGIN = "https://kitchen.example.com";
const DOC_A = "1AbCdEfGhIjKlMnOpQrStUvWxYzA";
const DOC_B = "1ZyXwVuTsRqPoNmLkJiHgFeDcBaB";

const { privateKey: TEST_SA_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const savedEnv = {
  GOOGLE_SERVICE_ACCOUNT_EMAIL: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  GOOGLE_DOCS_TOKEN_SECRET: process.env.GOOGLE_DOCS_TOKEN_SECRET,
};
const originalFetch = globalThis.fetch;

let kitchenAId: string;
let ownerAUserId: string;
let ownerACaller: ReturnType<typeof callerFor>;
let cookACaller: ReturnType<typeof callerFor>;
let kitchenBId: string;
let ownerBUserId: string;
let ownerBCaller: ReturnType<typeof callerFor>;

beforeEach(async () => {
  await client.exec(
    "delete from kitchen_google_doc_links; delete from doc_recipes; delete from kitchen_cook_log; delete from kitchen_queue; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_verification; delete from auth_user;",
  );
  await client.exec("delete from kitchens where slug <> 'home'");

  resetGoogleDocsTokenCacheForTests();
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = "sous-reader@example.com";
  process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = TEST_SA_KEY;
  process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";
  process.env.GOOGLE_DOCS_TOKEN_SECRET = TEST_SECRET;

  const seededA = await seedKitchen(db, {
    slug: "gdoc-a",
    name: "Kitchen A",
    role: "owner",
  });
  const seededB = await seedKitchen(db, {
    slug: "gdoc-b",
    name: "Kitchen B",
    role: "owner",
  });

  kitchenAId = seededA.kitchen.id;
  ownerAUserId = seededA.user.id;
  ownerACaller = callerFor(seededA.kitchen, { id: seededA.member.id, role: "owner" });
  cookACaller = callerFor(seededA.kitchen, { id: seededA.member.id, role: "cook" });

  kitchenBId = seededB.kitchen.id;
  ownerBUserId = seededB.user.id;
  ownerBCaller = callerFor(seededB.kitchen, { id: seededB.member.id, role: "owner" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetGoogleDocsTokenCacheForTests();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
});

describe("kitchen Google Doc links isolation, roles, CSRF, and sync error preservation", () => {
  it("isolates Google Doc links across kitchens and never exposes encrypted tokens", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "sa-access", expires_in: 3600 }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          title: "Kitchen A Cookbook",
          tabs: [],
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const saved = await ownerACaller.saveGoogleDocLink({
      doc: `https://docs.google.com/document/d/${DOC_A}/edit`,
      authMode: "service-account",
    });
    expect(saved.docId).toBe(DOC_A);
    expect(saved.docTitle).toBe("Kitchen A Cookbook");

    const viewA = await ownerACaller.getGoogleDocLink();
    expect(viewA.link).toMatchObject({
      docId: DOC_A,
      docTitle: "Kitchen A Cookbook",
      authMode: "service-account",
      needsReconnect: false,
    });
    expect(viewA.link).not.toHaveProperty("encryptedAccessToken");
    expect(viewA.link).not.toHaveProperty("encryptedRefreshToken");

    const viewB = await ownerBCaller.getGoogleDocLink();
    expect(viewB.link).toBeNull();

    // Unlinking in Kitchen B does not remove Kitchen A's link
    const unlinkB = await ownerBCaller.unlinkGoogleDoc();
    expect(unlinkB.unlinked).toBe(false);
    expect((await ownerACaller.getGoogleDocLink()).link?.docId).toBe(DOC_A);

    const unlinkA = await ownerACaller.unlinkGoogleDoc();
    expect(unlinkA.unlinked).toBe(true);
    expect((await ownerACaller.getGoogleDocLink()).link).toBeNull();
  });

  it("refuses cook members on saveGoogleDocLink, unlinkGoogleDoc, connect, and callback", async () => {
    await expect(
      cookACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "oauth" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(cookACaller.unlinkGoogleDoc()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    const cookConnect = await handleGoogleDocsConnect(
      new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${DOC_A}`, { headers: { "sec-fetch-site": "same-origin" } }),
      {
        db,
        env: { ...process.env, BETTER_AUTH_URL: ORIGIN },
        getOwnerAccess: async () => {
          const { OAuthHttpError } = await import("@/lib/kitchens/google-docs-oauth");
          throw new OAuthHttpError(403, "Only a kitchen owner can connect Google Docs.");
        },
      },
    );
    expect(cookConnect.status).toBe(403);
  });

  it("enforces CSRF cookie binding and user/kitchen identity on OAuth callback and encrypts stored tokens", async () => {
    const oauthEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BETTER_AUTH_URL: ORIGIN,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "csecret",
      GOOGLE_DOCS_TOKEN_SECRET: TEST_SECRET,
    };

    const connectRes = await handleGoogleDocsConnect(
      new Request(
        `${ORIGIN}/api/kitchen/google-docs/connect?doc=${encodeURIComponent(DOC_A)}&returnTo=${encodeURIComponent("/kitchen/settings")}`,
        { headers: { "sec-fetch-site": "same-origin" } },
      ),
      {
        db,
        env: oauthEnv,
        getOwnerAccess: async () => ({
          mode: "sign-in",
          userId: ownerAUserId,
          sessionEmail: "owner-a@example.com",
          kitchenId: kitchenAId,
        }),
      },
    );
    expect(connectRes.status).toBe(302);
    const location = new URL(connectRes.headers.get("location")!);
    expect(location.searchParams.get("scope")).toContain(
      "https://www.googleapis.com/auth/documents.readonly",
    );
    const state = location.searchParams.get("state")!;
    const setCookie = connectRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${GOOGLE_DOCS_OAUTH_COOKIE}=`);
    const cookieValue = setCookie.split(";")[0]!;

    // 1. Missing cookie rejected with 403
    const missingCookieRes = await handleGoogleDocsCallback(
      new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=auth-code&state=${encodeURIComponent(state)}`),
      {
        db,
        env: oauthEnv,
        getOwnerAccess: async () => ({
          mode: "sign-in",
          userId: ownerAUserId,
          sessionEmail: "owner-a@example.com",
          kitchenId: kitchenAId,
        }),
      },
    );
    expect(missingCookieRes.status).toBe(403);

    // 2. Different signed-in user/kitchen rejected with 403
    const wrongUserRes = await handleGoogleDocsCallback(
      new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=auth-code&state=${encodeURIComponent(state)}`, {
        headers: { cookie: cookieValue },
      }),
      {
        db,
        env: oauthEnv,
        getOwnerAccess: async () => ({
          mode: "sign-in",
          userId: ownerBUserId,
          sessionEmail: "owner-b@example.com",
          kitchenId: kitchenBId,
        }),
      },
    );
    expect(wrongUserRes.status).toBe(403);

    // 3. Valid callback exchanges code, encrypts tokens at rest, and clears CSRF cookie
    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({
            access_token: "raw-access-token-secret",
            refresh_token: "raw-refresh-token-secret",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      if (s.includes("oauth2/v2/userinfo")) {
        return new Response(JSON.stringify({ email: "owner-a@example.com" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ title: "OAuth Recipe Book", tabs: [] }), {
        status: 200,
      });
    });

    const okRes = await handleGoogleDocsCallback(
      new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=auth-code&state=${encodeURIComponent(state)}`, {
        headers: { cookie: cookieValue },
      }),
      {
        db,
        env: oauthEnv,
        fetchFn: fetchMock as unknown as typeof fetch,
        getOwnerAccess: async () => ({
          mode: "sign-in",
          userId: ownerAUserId,
          sessionEmail: "owner-a@example.com",
          kitchenId: kitchenAId,
        }),
      },
    );
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc=connected`);
    expect(okRes.headers.get("set-cookie")).toContain("Max-Age=0");

    const [rowA] = await db
      .select()
      .from(kitchenGoogleDocLinks)
      .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenAId));
    expect(rowA).toBeTruthy();
    expect(rowA?.docId).toBe(DOC_A);
    expect(rowA?.docTitle).toBe("OAuth Recipe Book");
    expect(rowA?.connectedEmail).toBe("owner-a@example.com");
    expect(rowA?.encryptedAccessToken).toBeTruthy();
    expect(rowA?.encryptedRefreshToken).toBeTruthy();
    expect(rowA?.encryptedAccessToken).not.toContain("raw-access-token-secret");
    expect(rowA?.encryptedRefreshToken).not.toContain("raw-refresh-token-secret");
    expect(decryptToken(rowA!.encryptedAccessToken!, TEST_SECRET)).toBe("raw-access-token-secret");
    expect(decryptToken(rowA!.encryptedRefreshToken!, TEST_SECRET)).toBe("raw-refresh-token-secret");
  });

  it("records lastSyncError and preserves existing doc_recipes when Google Doc sync fails", async () => {
    await db.insert(docRecipes).values({
      kitchenId: kitchenAId,
      docSlug: "kept-soup",
      name: "Kept Soup",
      category: "soups",
      categoryTitle: "Soups",
      ingredients: [
        { item: "onion", amount: "1" },
        { item: "broth", amount: "4", unit: "cups" },
      ],
      steps: ["Simmer 20 minutes."],
      tags: [],
      notes: null,
      rawDocText: "Kept Soup\n1 onion\n4 cups broth\nSimmer 20 minutes.",
      docPosition: 1,
    });
    await db.insert(kitchenGoogleDocLinks).values({
      kitchenId: kitchenAId,
      docId: DOC_B,
      docTitle: "Household Book",
      authMode: "oauth",
      encryptedAccessToken: encryptToken("expired-token", TEST_SECRET),
      encryptedRefreshToken: encryptToken("1//revoked-refresh", TEST_SECRET),
      tokenExpiresAt: new Date(Date.now() - 60_000),
      connectedEmail: "owner-a@example.com",
    });

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    ) as unknown as typeof fetch;

    await expect(syncRecipesFromDoc(kitchenAId)).rejects.toThrow(
      /Couldn't read the recipe library/,
    );

    const [updatedLink] = await db
      .select()
      .from(kitchenGoogleDocLinks)
      .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenAId));
    expect(updatedLink?.lastSyncError).toContain("Reconnect Google");

    const rowsA = await db
      .select()
      .from(docRecipes)
      .where(eq(docRecipes.kitchenId, kitchenAId));
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]?.docSlug).toBe("kept-soup");
  });
});

describe("Google Doc OAuth callback state: refused before any token exchange or write", () => {
  const T0 = Date.UTC(2026, 11, 13, 14, 0, 0);
  const STATE_TTL_MS = 10 * 60 * 1000;

  function oauthEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      BETTER_AUTH_URL: ORIGIN,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "csecret",
      GOOGLE_DOCS_TOKEN_SECRET: TEST_SECRET,
    };
  }

  const ownerA = async () => ({
    mode: "sign-in" as const,
    userId: ownerAUserId,
    sessionEmail: "owner-a@example.com",
    kitchenId: kitchenAId,
  });

  /** A real connect for owner A at `nowMs`: the state Google echoes back and the cookie value set beside it. */
  async function connectAt(nowMs: number, doc = DOC_A): Promise<{ state: string; cookieState: string }> {
    const res = await handleGoogleDocsConnect(
      new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${encodeURIComponent(doc)}`, { headers: { "sec-fetch-site": "same-origin" } }),
      { db, env: oauthEnv(), nowMs: () => nowMs, getOwnerAccess: ownerA },
    );
    expect(res.status).toBe(302);
    const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const cookieState = decodeURIComponent(cookie.slice(`${GOOGLE_DOCS_OAUTH_COOKIE}=`.length));
    expect(cookieState).toBe(state);
    return { state, cookieState };
  }

  /** Google's answer to a code exchange, should the callback ever get that far. */
  function googleFetch() {
    return vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "attacker-access", refresh_token: "attacker-refresh", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (s.includes("oauth2/v2/userinfo")) {
        return new Response(JSON.stringify({ email: "owner-a@example.com" }), { status: 200 });
      }
      return new Response(JSON.stringify({ title: "Recipe Book", tabs: [] }), { status: 200 });
    });
  }

  async function callback(opts: { state: string; cookieState: string; nowMs: number; fetchFn: ReturnType<typeof googleFetch> }) {
    return handleGoogleDocsCallback(
      new Request(
        `${ORIGIN}/api/kitchen/google-docs/callback?code=auth-code&state=${encodeURIComponent(opts.state)}`,
        { headers: { cookie: `${GOOGLE_DOCS_OAUTH_COOKIE}=${encodeURIComponent(opts.cookieState)}` } },
      ),
      {
        db,
        env: oauthEnv(),
        fetchFn: opts.fetchFn as unknown as typeof fetch,
        nowMs: () => opts.nowMs,
        getOwnerAccess: ownerA,
      },
    );
  }

  async function linkRowsForA() {
    return db.select().from(kitchenGoogleDocLinks).where(eq(kitchenGoogleDocLinks.kitchenId, kitchenAId));
  }

  it("refuses to start a connect from another site, so a page elsewhere can't put its own Doc in the state", async () => {
    for (const site of ["cross-site", "same-site", "none"]) {
      const res = await handleGoogleDocsConnect(
        new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${encodeURIComponent(DOC_B)}`, {
          headers: { "sec-fetch-site": site },
        }),
        { db, env: oauthEnv(), nowMs: () => T0, getOwnerAccess: ownerA },
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("location")).toBeNull();
    }
    // A browser that sends no Sec-Fetch-Site must show a Referer from the app.
    for (const headers of [{}, { referer: "https://evil.example/page" }] as Record<string, string>[]) {
      const res = await handleGoogleDocsConnect(
        new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${encodeURIComponent(DOC_B)}`, { headers }),
        { db, env: oauthEnv(), nowMs: () => T0, getOwnerAccess: ownerA },
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    // From the app's own pages it starts.
    for (const headers of [
      { "sec-fetch-site": "same-origin" },
      { referer: `${ORIGIN}/kitchen/settings` },
    ] as Record<string, string>[]) {
      const res = await handleGoogleDocsConnect(
        new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${encodeURIComponent(DOC_B)}`, { headers }),
        { db, env: oauthEnv(), nowMs: () => T0, getOwnerAccess: ownerA },
      );
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get("location")!).host).toBe("accounts.google.com");
    }
  });

  it("refuses a state that differs from the cookie, even when both are validly signed for this owner", async () => {
    const first = await connectAt(T0, DOC_A);
    const second = await connectAt(T0 + 1_000, DOC_B);
    expect(second.state).not.toBe(first.state);
    const fetchFn = googleFetch();

    const res = await callback({ state: second.state, cookieState: first.cookieState, nowMs: T0 + 2_000, fetchFn });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Invalid Google OAuth CSRF state." });
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await linkRowsForA()).toHaveLength(0);
  });

  it("refuses a state whose signature or payload was tampered with, even when the cookie carries the same tampered value", async () => {
    const { state } = await connectAt(T0);
    const [payload, sig] = state.split(".") as [string, string];

    // Another doc id swapped into the payload, the original signature kept.
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const swappedPayload = Buffer.from(JSON.stringify({ ...decoded, docId: DOC_B }), "utf8").toString("base64url");
    // The signature changed in its first character, the payload kept.
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);

    for (const tampered of [`${swappedPayload}.${sig}`, `${payload}.${flipped}`, `${payload}.`]) {
      const fetchFn = googleFetch();
      const res = await callback({ state: tampered, cookieState: tampered, nowMs: T0 + 1_000, fetchFn });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Tampered Google OAuth state." });
      expect(fetchFn).not.toHaveBeenCalled();
    }
    expect(await linkRowsForA()).toHaveLength(0);
  });

  it("sends the owner back to Settings with an error when Google's token endpoint can't be reached", async () => {
    const { state, cookieState } = await connectAt(T0);
    const fetchFn = vi.fn(async (url: string | URL) => {
      if (String(url).includes("oauth2.googleapis.com/token")) {
        throw new TypeError("fetch failed");
      }
      return new Response("{}", { status: 200 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await callback({ state, cookieState, nowMs: T0 + 1_000, fetchFn: fetchFn as unknown as ReturnType<typeof googleFetch> });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc_error=exchange_failed`);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fetch failed"));
    expect(await linkRowsForA()).toHaveLength(0);
    warn.mockRestore();
  });

  it("refuses a state at or after its ten-minute expiry, and accepts it a moment before", async () => {
    for (const nowMs of [T0 + STATE_TTL_MS, T0 + STATE_TTL_MS + 60_000, T0 + 24 * 60 * 60 * 1000]) {
      const { state, cookieState } = await connectAt(T0);
      const fetchFn = googleFetch();
      const res = await callback({ state, cookieState, nowMs, fetchFn });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Expired or invalid Google OAuth state." });
      expect(fetchFn).not.toHaveBeenCalled();
    }
    expect(await linkRowsForA()).toHaveLength(0);

    const { state, cookieState } = await connectAt(T0);
    const fetchFn = googleFetch();
    const res = await callback({ state, cookieState, nowMs: T0 + STATE_TTL_MS - 1, fetchFn });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc=connected`);
    expect(await linkRowsForA()).toHaveLength(1);
  });
});

describe("saving a Google Doc link", () => {
  function docsFetch(title: string | null) {
    return vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (s.includes("oauth2/v2/userinfo")) {
        return new Response(JSON.stringify({ email: "owner-a@example.com" }), { status: 200 });
      }
      if (title === null) {
        return new Response(JSON.stringify({ error: { code: 403 } }), { status: 403 });
      }
      return new Response(JSON.stringify({ title, tabs: [] }), { status: 200 });
    });
  }

  async function linkFor(kitchenId: string) {
    const [row] = await db
      .select()
      .from(kitchenGoogleDocLinks)
      .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenId));
    return row ?? null;
  }

  it("leaves a working link alone until Google consent for the new Doc completes", async () => {
    globalThis.fetch = docsFetch("Old Book") as unknown as typeof fetch;
    await ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" });

    const saved = await ownerACaller.saveGoogleDocLink({ doc: DOC_B, authMode: "oauth" });
    expect(saved.connectUrl).toContain(`doc=${DOC_B}`);

    // Nothing changed yet: the owner may cancel on Google's screen.
    expect(await linkFor(kitchenAId)).toMatchObject({
      docId: DOC_A,
      docTitle: "Old Book",
      authMode: "service-account",
    });

    // Consent completes, but the new Doc can't be read yet: the old Doc's
    // title must not stay on the new Doc.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BETTER_AUTH_URL: ORIGIN,
      GOOGLE_DOCS_TOKEN_SECRET: TEST_SECRET,
    };
    const ownerA = async () => ({
      mode: "sign-in" as const,
      userId: ownerAUserId,
      sessionEmail: "owner-a@example.com",
      kitchenId: kitchenAId,
    });
    const connect = await handleGoogleDocsConnect(new Request(`${ORIGIN}${saved.connectUrl}`, { headers: { "sec-fetch-site": "same-origin" } }), {
      db,
      env,
      getOwnerAccess: ownerA,
    });
    const state = new URL(connect.headers.get("location")!).searchParams.get("state")!;
    const cookie = (connect.headers.get("set-cookie") ?? "").split(";")[0]!;
    const res = await handleGoogleDocsCallback(
      new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=c&state=${encodeURIComponent(state)}`, {
        headers: { cookie },
      }),
      { db, env, fetchFn: docsFetch(null) as unknown as typeof fetch, getOwnerAccess: ownerA },
    );
    expect(res.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc=connected`);
    expect(await linkFor(kitchenAId)).toMatchObject({
      docId: DOC_B,
      docTitle: null,
      authMode: "oauth",
    });
  });

  it("doesn't keep a stored refresh token the current secret can't open, and never records the Sous email as the Google account", async () => {
    const OLD_SECRET = "an-older-token-secret-of-32-bytes!";
    await db.insert(kitchenGoogleDocLinks).values({
      kitchenId: kitchenAId,
      docId: DOC_A,
      docTitle: "Book",
      authMode: "oauth",
      encryptedAccessToken: encryptToken("access-a", OLD_SECRET),
      encryptedRefreshToken: encryptToken("refresh-a", OLD_SECRET),
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
      connectedEmail: "a@example.com",
    });
    const env: NodeJS.ProcessEnv = { ...process.env, BETTER_AUTH_URL: ORIGIN, GOOGLE_DOCS_TOKEN_SECRET: TEST_SECRET };
    const ownerA = async () => ({
      mode: "sign-in" as const,
      userId: ownerAUserId,
      sessionEmail: "owner-a@example.com",
      kitchenId: kitchenAId,
    });
    const reconnect = async (google: { email: string | null; refresh?: string }) => {
      const connect = await handleGoogleDocsConnect(
        new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${DOC_A}`, {
          headers: { "sec-fetch-site": "same-origin" },
        }),
        { db, env, getOwnerAccess: ownerA },
      );
      const state = new URL(connect.headers.get("location")!).searchParams.get("state")!;
      const cookie = (connect.headers.get("set-cookie") ?? "").split(";")[0]!;
      const fetchFn = vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.includes("oauth2.googleapis.com/token")) {
          return new Response(
            JSON.stringify({ access_token: "access-new", expires_in: 3600, ...(google.refresh ? { refresh_token: google.refresh } : {}) }),
            { status: 200 },
          );
        }
        if (s.includes("oauth2/v2/userinfo")) {
          return google.email
            ? new Response(JSON.stringify({ email: google.email }), { status: 200 })
            : new Response("unavailable", { status: 503 });
        }
        return new Response(JSON.stringify({ title: "Book", tabs: [] }), { status: 200 });
      });
      return handleGoogleDocsCallback(
        new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=c&state=${encodeURIComponent(state)}`, {
          headers: { cookie },
        }),
        { db, env, fetchFn: fetchFn as unknown as typeof fetch, getOwnerAccess: ownerA },
      );
    };

    // The secret changed since the link was made: the same account without a
    // new refresh token can't be called connected.
    const rotated = await reconnect({ email: "a@example.com" });
    expect(rotated.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc_error=missing_refresh_token`);
    const afterRotated = await linkFor(kitchenAId);
    expect(decryptToken(afterRotated!.encryptedRefreshToken!, OLD_SECRET)).toBe("refresh-a");
    expect(afterRotated?.connectedEmail).toBe("a@example.com");

    // Google's account lookup fails: the link is stored without an account
    // email rather than with the Sous sign-in email.
    const unknown = await reconnect({ email: null, refresh: "refresh-new" });
    expect(unknown.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc=connected`);
    const row = await linkFor(kitchenAId);
    expect(row?.connectedEmail).toBeNull();
    expect(decryptToken(row!.encryptedRefreshToken!, TEST_SECRET)).toBe("refresh-new");

    // So a later reconnect by the Sous account without a refresh token can't
    // borrow that refresh token.
    const borrowed = await reconnect({ email: "owner-a@example.com" });
    expect(borrowed.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc_error=missing_refresh_token`);
  });

  it("keeps a stored refresh token on a reconnect only when the same Google account consented", async () => {
    await db.insert(kitchenGoogleDocLinks).values({
      kitchenId: kitchenAId,
      docId: DOC_A,
      docTitle: "Book",
      authMode: "oauth",
      encryptedAccessToken: encryptToken("access-a", TEST_SECRET),
      encryptedRefreshToken: encryptToken("refresh-a", TEST_SECRET),
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
      connectedEmail: "a@example.com",
    });
    const env: NodeJS.ProcessEnv = { ...process.env, BETTER_AUTH_URL: ORIGIN, GOOGLE_DOCS_TOKEN_SECRET: TEST_SECRET };
    const ownerA = async () => ({
      mode: "sign-in" as const,
      userId: ownerAUserId,
      sessionEmail: "owner-a@example.com",
      kitchenId: kitchenAId,
    });
    // Google answers the code exchange with an access token only.
    const reconnectAs = async (email: string) => {
      const connect = await handleGoogleDocsConnect(
        new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${DOC_A}`, { headers: { "sec-fetch-site": "same-origin" } }),
        { db, env, getOwnerAccess: ownerA },
      );
      const state = new URL(connect.headers.get("location")!).searchParams.get("state")!;
      const cookie = (connect.headers.get("set-cookie") ?? "").split(";")[0]!;
      const fetchFn = vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.includes("oauth2.googleapis.com/token")) {
          return new Response(JSON.stringify({ access_token: `access-${email}`, expires_in: 3600 }), { status: 200 });
        }
        if (s.includes("oauth2/v2/userinfo")) {
          return new Response(JSON.stringify({ email }), { status: 200 });
        }
        return new Response(JSON.stringify({ title: "Book", tabs: [] }), { status: 200 });
      });
      return handleGoogleDocsCallback(
        new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=c&state=${encodeURIComponent(state)}`, {
          headers: { cookie },
        }),
        { db, env, fetchFn: fetchFn as unknown as typeof fetch, getOwnerAccess: ownerA },
      );
    };

    const other = await reconnectAs("b@example.com");
    expect(other.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc_error=missing_refresh_token`);
    const afterOther = await linkFor(kitchenAId);
    expect(afterOther?.connectedEmail).toBe("a@example.com");
    expect(decryptToken(afterOther!.encryptedAccessToken!, TEST_SECRET)).toBe("access-a");
    expect(decryptToken(afterOther!.encryptedRefreshToken!, TEST_SECRET)).toBe("refresh-a");

    const same = await reconnectAs("A@example.com");
    expect(same.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc=connected`);
    const afterSame = await linkFor(kitchenAId);
    expect(decryptToken(afterSame!.encryptedAccessToken!, TEST_SECRET)).toBe("access-A@example.com");
    expect(decryptToken(afterSame!.encryptedRefreshToken!, TEST_SECRET)).toBe("refresh-a");
  });

  it("lets a kitchen re-save its service-account Doc after another kitchen links it with Google, and says nothing where service-account mode is off", async () => {
    globalThis.fetch = docsFetch("Kitchen A Cookbook") as unknown as typeof fetch;
    await ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" });

    // Kitchen B links the same Doc with its own Google account, all the way.
    const env: NodeJS.ProcessEnv = { ...process.env, BETTER_AUTH_URL: ORIGIN, GOOGLE_DOCS_TOKEN_SECRET: TEST_SECRET };
    const ownerB = async () => ({
      mode: "sign-in" as const,
      userId: ownerBUserId,
      sessionEmail: "owner-b@example.com",
      kitchenId: kitchenBId,
    });
    const connect = await handleGoogleDocsConnect(
      new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=${DOC_A}`, {
        headers: { "sec-fetch-site": "same-origin" },
      }),
      { db, env, getOwnerAccess: ownerB },
    );
    const state = new URL(connect.headers.get("location")!).searchParams.get("state")!;
    const cookie = (connect.headers.get("set-cookie") ?? "").split(";")[0]!;
    const res = await handleGoogleDocsCallback(
      new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=c&state=${encodeURIComponent(state)}`, {
        headers: { cookie },
      }),
      { db, env, fetchFn: docsFetch("Kitchen A Cookbook") as unknown as typeof fetch, getOwnerAccess: ownerB },
    );
    expect(res.headers.get("location")).toBe(`${ORIGIN}/kitchen/settings?gdoc=connected`);
    expect(await linkFor(kitchenBId)).toMatchObject({ docId: DOC_A, authMode: "oauth" });

    await expect(
      ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" }),
    ).resolves.toMatchObject({ docId: DOC_A, authMode: "service-account" });

    // With no service account configured, a service-account save answers
    // "not configured", never whether another kitchen linked the Doc.
    await ownerBCaller.unlinkGoogleDoc();
    delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    delete process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
    await expect(
      ownerBCaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("keeps a Doc another kitchen linked by its own account out of a new service-account link", async () => {
    // Kitchen A links its Doc by service account, then switches to its own
    // Google account; the Doc may still be shared with the service account.
    globalThis.fetch = docsFetch("Kitchen A Cookbook") as unknown as typeof fetch;
    await ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" });
    await db
      .update(kitchenGoogleDocLinks)
      .set({
        authMode: "oauth",
        encryptedAccessToken: encryptToken("access-a", TEST_SECRET),
        encryptedRefreshToken: encryptToken("refresh-a", TEST_SECRET),
        connectedEmail: "a@example.com",
      })
      .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenAId));
    const fetchesBefore = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    await expect(
      ownerBCaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchesBefore);
    expect(await linkFor(kitchenBId)).toBeNull();
  });

  it("names the token secret when oauth mode is refused for want of one", async () => {
    const savedAuthSecret = process.env.BETTER_AUTH_SECRET;
    delete process.env.GOOGLE_DOCS_TOKEN_SECRET;
    delete process.env.BETTER_AUTH_SECRET;
    try {
      await expect(
        ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "oauth" }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("GOOGLE_DOCS_TOKEN_SECRET") });
    } finally {
      if (savedAuthSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = savedAuthSecret;
    }
  });

  it("refuses a service-account link to a Doc another kitchen already linked", async () => {
    globalThis.fetch = docsFetch("Kitchen A Cookbook") as unknown as typeof fetch;
    await ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" });
    const fetchesBefore = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    await expect(
      ownerBCaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Refused before the service account read anything for Kitchen B.
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchesBefore);
    expect(await linkFor(kitchenBId)).toBeNull();

    // Kitchen A may save its own Doc again; Kitchen B may link another Doc,
    // or this one with its own Google account.
    await expect(
      ownerACaller.saveGoogleDocLink({ doc: DOC_A, authMode: "service-account" }),
    ).resolves.toMatchObject({ docId: DOC_A });
    await expect(
      ownerBCaller.saveGoogleDocLink({ doc: DOC_B, authMode: "service-account" }),
    ).resolves.toMatchObject({ docId: DOC_B });
    await expect(
      ownerBCaller.saveGoogleDocLink({ doc: DOC_A, authMode: "oauth" }),
    ).resolves.toMatchObject({ docId: DOC_A, authMode: "oauth" });
  });
});

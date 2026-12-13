import type { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", async () =>
  (await import("../__tests__/test-db")).mockDbModule(),
);

// The two boundaries the route crosses before its own rules: Better Auth's
// session lookup, and the deployment's start-up check (env vars, covered by
// deployment.test.ts). Everything after them runs for real on PGlite.
const getSession = vi.fn();
vi.mock("@/lib/auth/auth", () => ({
  getAuth: () => ({ api: { getSession } }),
}));
let deploymentMode: "sign-in" | "single-kitchen" = "sign-in";
vi.mock("@/lib/kitchens/deployment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/kitchens/deployment")>()),
  ensureDeploymentReady: vi.fn(async () => deploymentMode),
}));

import * as dbModule from "@/lib/db";
import { db } from "@/lib/db";
import { seedKitchen } from "@/lib/__tests__/kitchens";
import {
  defaultGetOwnerAccess,
  handleGoogleDocsCallback,
  handleGoogleDocsConnect,
  OAuthHttpError,
} from "./google-docs-oauth";

const client = (dbModule as unknown as { client: PGlite }).client;
const ORIGIN = "https://kitchen.example.com";
const ENV = {
  BETTER_AUTH_URL: ORIGIN,
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csecret",
  GOOGLE_DOCS_TOKEN_SECRET: "test-google-docs-token-secret-32-bytes",
};

function sessionFor(user: { id: string; email: string }) {
  return { user: { id: user.id, email: user.email, name: "Test" }, session: { id: "s" } };
}

beforeEach(async () => {
  await client.exec(
    "delete from kitchen_google_doc_links; delete from invites; delete from members; delete from auth_session; delete from auth_account; delete from auth_verification; delete from auth_user;",
  );
  await client.exec("delete from kitchens where slug <> 'home'");
  getSession.mockReset();
  deploymentMode = "sign-in";
});

describe("defaultGetOwnerAccess: who may connect a kitchen's Google Doc", () => {
  it("gives a kitchen owner their own kitchen", async () => {
    const owner = await seedKitchen(db, { slug: "gdoc-owner", name: "Owner's", role: "owner" });
    getSession.mockResolvedValue(sessionFor(owner.user));

    await expect(defaultGetOwnerAccess(new Headers(), db)).resolves.toEqual({
      mode: "sign-in",
      userId: owner.user.id,
      sessionEmail: owner.user.email,
      kitchenId: owner.kitchen.id,
    });
  });

  it("refuses a cook member with 403", async () => {
    const cook = await seedKitchen(db, { slug: "gdoc-cook", name: "Cook's", role: "cook" });
    getSession.mockResolvedValue(sessionFor(cook.user));

    await expect(defaultGetOwnerAccess(new Headers(), db)).rejects.toMatchObject({
      name: "OAuthHttpError",
      status: 403,
    });
  });

  it("refuses with 401 when nobody is signed in", async () => {
    getSession.mockResolvedValue(null);

    await expect(defaultGetOwnerAccess(new Headers(), db)).rejects.toMatchObject({
      name: "OAuthHttpError",
      status: 401,
    });
  });

  it("refuses a signed-in account with no kitchen and no invitation with 403, on both routes", async () => {
    const stranger = { id: "user_stranger", email: "stranger@example.com" };
    getSession.mockResolvedValue(sessionFor(stranger));

    const err = await defaultGetOwnerAccess(new Headers(), db).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthHttpError);
    expect(err).toMatchObject({ status: 403 });

    const connect = await handleGoogleDocsConnect(
      new Request(`${ORIGIN}/api/kitchen/google-docs/connect?doc=1AbCdEfGhIjKlMnOpQrStUvWxYz`, { headers: { "sec-fetch-site": "same-origin" } }),
      { db, env: ENV },
    );
    expect(connect.status).toBe(403);
    expect(await connect.json()).toEqual({ error: "This account has no kitchen." });
    const callback = await handleGoogleDocsCallback(
      new Request(`${ORIGIN}/api/kitchen/google-docs/callback?code=c&state=s`),
      { db, env: ENV },
    );
    expect(callback.status).toBe(403);
    expect(callback.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("gives the home kitchen in single-kitchen mode, with no session read", async () => {
    deploymentMode = "single-kitchen";

    const access = await defaultGetOwnerAccess(new Headers(), db);
    expect(access).toMatchObject({ mode: "single-kitchen", userId: null, sessionEmail: null });
    expect(typeof access.kitchenId).toBe("string");
    expect(getSession).not.toHaveBeenCalled();
  });
});

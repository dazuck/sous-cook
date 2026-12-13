import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getAuth } from "@/lib/auth/auth";
import { db, kitchenGoogleDocLinks } from "@/lib/db";
import {
  extractGoogleDocId,
  fetchGoogleDoc,
  fetchGoogleUserEmail,
  isGoogleDocsOAuthConfigured,
} from "@/lib/google-docs";
import { resolveAccess } from "./access";
import { NotInvitedError } from "./invites";
import {
  DeploymentConfigError,
  ensureDeploymentReady,
  getBetterAuthOrigin,
  type DeploymentMode,
} from "./deployment";
import {
  decryptToken,
  encryptToken,
  resolveTokenEncryptionSecret,
  tokenSecretFromEnv,
} from "./token-crypto";

export const GOOGLE_DOCS_OAUTH_COOKIE = "sous-gdoc-oauth";
const STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 10_000;
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const CALLBACK_PATH = "/api/kitchen/google-docs/callback";
const GOOGLE_DOCS_OAUTH_SCOPES = [
  "email",
  "https://www.googleapis.com/auth/documents.readonly",
].join(" ");

export interface GoogleDocsOAuthState {
  nonce: string;
  userId: string | null;
  kitchenId: string;
  docId: string;
  returnTo: string;
  exp: number;
}

export interface RouteOwnerAccess {
  mode: DeploymentMode;
  userId: string | null;
  sessionEmail: string | null;
  kitchenId: string;
}

export interface GoogleDocsOAuthDeps {
  db?: typeof db;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  getOwnerAccess?: (
    headers: Headers,
    database: typeof db,
  ) => Promise<RouteOwnerAccess>;
}

export class OAuthHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "OAuthHttpError";
  }
}

export function sanitizeReturnTo(raw: string | null): string {
  if (!raw) return "/kitchen/settings";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/kitchen") || trimmed.startsWith("//")) {
    return "/kitchen/settings";
  }
  return trimmed;
}

function getCookieValue(headers: Headers, name: string): string | null {
  const raw = headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function buildCookieHeader(
  value: string,
  origin: string,
  maxAgeSeconds: number,
): string {
  const parts = [
    `${GOOGLE_DOCS_OAUTH_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/api/kitchen/google-docs",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (origin.startsWith("https://")) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function signState(
  payload: GoogleDocsOAuthState,
  secret: string,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifySignedOAuthState(opts: {
  stateParam: string | null;
  cookieValue: string | null;
  currentUserId: string | null;
  currentKitchenId: string;
  secret: string;
  nowMs?: number;
}): GoogleDocsOAuthState {
  const { stateParam, cookieValue, currentUserId, currentKitchenId, secret } =
    opts;
  const nowMs = opts.nowMs ?? Date.now();

  if (!stateParam || !cookieValue) {
    throw new OAuthHttpError(403, "Missing Google OAuth CSRF state.");
  }
  if (!safeEqualUtf8(stateParam, cookieValue)) {
    throw new OAuthHttpError(403, "Invalid Google OAuth CSRF state.");
  }

  const dotIdx = stateParam.indexOf(".");
  if (dotIdx <= 0) {
    throw new OAuthHttpError(403, "Malformed Google OAuth state.");
  }
  const encoded = stateParam.slice(0, dotIdx);
  const providedSig = stateParam.slice(dotIdx + 1);
  const expectedSig = createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  if (!safeEqualUtf8(providedSig, expectedSig)) {
    throw new OAuthHttpError(403, "Tampered Google OAuth state.");
  }

  let parsed: GoogleDocsOAuthState;
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as GoogleDocsOAuthState;
  } catch {
    throw new OAuthHttpError(403, "Corrupt Google OAuth state.");
  }

  if (
    !parsed ||
    typeof parsed.exp !== "number" ||
    parsed.exp <= nowMs ||
    !extractGoogleDocId(parsed.docId ?? "")
  ) {
    throw new OAuthHttpError(403, "Expired or invalid Google OAuth state.");
  }
  if (
    parsed.userId !== currentUserId ||
    parsed.kitchenId !== currentKitchenId
  ) {
    throw new OAuthHttpError(
      403,
      "Google OAuth state does not belong to the signed-in kitchen owner.",
    );
  }
  return parsed;
}

function resolveRequestOrigin(
  request: Request,
  env: Record<string, string | undefined>,
): string {
  if (env.BETTER_AUTH_URL?.trim()) {
    return getBetterAuthOrigin(env);
  }
  return new URL(request.url).origin;
}

function opensUnder(encrypted: string | null, secret: string): boolean {
  if (!encrypted) return false;
  try {
    decryptToken(encrypted, secret);
    return true;
  } catch {
    return false;
  }
}

function startedFromApp(request: Request, appOrigin: string): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite) return fetchSite === "same-origin";
  const referer = request.headers.get("referer");
  if (!referer) return false;
  try {
    return new URL(referer).origin === appOrigin;
  } catch {
    return false;
  }
}

export async function defaultGetOwnerAccess(
  headers: Headers,
  database: typeof db,
): Promise<RouteOwnerAccess> {
  let mode: DeploymentMode;
  try {
    mode = await ensureDeploymentReady(database);
  } catch (err) {
    if (err instanceof DeploymentConfigError) {
      throw new OAuthHttpError(500, err.message);
    }
    throw err;
  }

  if (mode === "single-kitchen") {
    const access = await resolveAccess({ mode: "single-kitchen" }, database);
    return {
      mode,
      userId: null,
      sessionEmail: null,
      kitchenId: access.kitchen.id,
    };
  }

  const sessionRes = await getAuth().api.getSession({ headers });
  if (!sessionRes) {
    throw new OAuthHttpError(401, "Sign in required.");
  }
  let access: Awaited<ReturnType<typeof resolveAccess>>;
  try {
    access = await resolveAccess(
      { mode: "sign-in", user: sessionRes.user },
      database,
    );
  } catch (err) {
    // Signed in, but with no kitchen and no invitation: refused, as the
    // tRPC layer refuses it, not a 500.
    if (err instanceof NotInvitedError) {
      throw new OAuthHttpError(403, "This account has no kitchen.");
    }
    throw err;
  }
  if (access.member?.role !== "owner") {
    throw new OAuthHttpError(
      403,
      "Only a kitchen owner can connect Google Docs.",
    );
  }
  return {
    mode,
    userId: sessionRes.user.id,
    sessionEmail: sessionRes.user.email,
    kitchenId: access.kitchen.id,
  };
}

function redirectWithQuery(
  origin: string,
  returnTo: string,
  key: "gdoc" | "gdoc_error",
  value: string,
): NextResponse {
  const target = new URL(returnTo, origin);
  target.searchParams.set(key, value);
  return NextResponse.redirect(target, 302);
}

/**
 * Starts the Google Docs read-only OAuth flow (`documents.readonly`), bound via
 * an HttpOnly signed CSRF cookie to the current kitchen owner.
 */
export async function handleGoogleDocsConnect(
  request: Request,
  deps: GoogleDocsOAuthDeps = {},
): Promise<Response> {
  const database = deps.db ?? db;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now;
  const getOwnerAccess = deps.getOwnerAccess ?? defaultGetOwnerAccess;

  // A connect starts only from the app's own pages: a page on another site,
  // or a link in an email or chat (Sec-Fetch-Site: none), could otherwise
  // send a signed-in owner here with its own `doc`, and one click on Google's
  // screen would link the kitchen to it. A browser that sends no
  // Sec-Fetch-Site must show a Referer from the app instead.
  if (!startedFromApp(request, resolveRequestOrigin(request, env))) {
    return NextResponse.json(
      { error: "Start connecting Google from the kitchen's Settings." },
      { status: 403 },
    );
  }

  let access: RouteOwnerAccess;
  try {
    access = await getOwnerAccess(request.headers, database);
  } catch (err) {
    if (err instanceof OAuthHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  const origin = resolveRequestOrigin(request, env);
  const url = new URL(request.url);
  const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"));

  if (!isGoogleDocsOAuthConfigured(env)) {
    return redirectWithQuery(
      origin,
      returnTo,
      "gdoc_error",
      "oauth_not_configured",
    );
  }

  let secret: string;
  try {
    secret = resolveTokenEncryptionSecret(tokenSecretFromEnv(env));
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Token encryption secret not configured.",
      },
      { status: 500 },
    );
  }

  const docParam = url.searchParams.get("doc") ?? "";
  let docId = extractGoogleDocId(docParam);
  if (!docId) {
    const [existing] = await database
      .select({ docId: kitchenGoogleDocLinks.docId })
      .from(kitchenGoogleDocLinks)
      .where(eq(kitchenGoogleDocLinks.kitchenId, access.kitchenId))
      .limit(1);
    docId = existing?.docId ?? null;
  }
  if (!docId) {
    return redirectWithQuery(origin, returnTo, "gdoc_error", "invalid_doc");
  }

  const statePayload: GoogleDocsOAuthState = {
    nonce: randomBytes(24).toString("base64url"),
    userId: access.userId,
    kitchenId: access.kitchenId,
    docId,
    returnTo,
    exp: nowMs() + STATE_TTL_MS,
  };
  const signedState = signState(statePayload, secret);

  const authUrl = new URL(GOOGLE_AUTH_URL);
  authUrl.searchParams.set("client_id", env.GOOGLE_CLIENT_ID!.trim());
  authUrl.searchParams.set("redirect_uri", `${origin}${CALLBACK_PATH}`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", GOOGLE_DOCS_OAUTH_SCOPES);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("state", signedState);
  if (access.sessionEmail) {
    authUrl.searchParams.set("login_hint", access.sessionEmail);
  }

  const response = NextResponse.redirect(authUrl, 302);
  response.headers.append(
    "set-cookie",
    buildCookieHeader(signedState, origin, STATE_TTL_MS / 1000),
  );
  return response;
}

/**
 * Handles the Google Docs OAuth callback, verifying owner identity + CSRF
 * state, exchanging the authorization code, encrypting tokens at rest, and
 * persisting the kitchen's linked doc row.
 */
export async function handleGoogleDocsCallback(
  request: Request,
  deps: GoogleDocsOAuthDeps = {},
): Promise<Response> {
  const database = deps.db ?? db;
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchFn ?? fetch;
  const nowMs = deps.nowMs ?? Date.now;
  const getOwnerAccess = deps.getOwnerAccess ?? defaultGetOwnerAccess;

  const origin = resolveRequestOrigin(request, env);
  const clearCookie = buildCookieHeader("", origin, 0);
  const attachClearCookie = (res: Response): Response => {
    res.headers.append("set-cookie", clearCookie);
    return res;
  };

  let access: RouteOwnerAccess;
  try {
    access = await getOwnerAccess(request.headers, database);
  } catch (err) {
    if (err instanceof OAuthHttpError) {
      return attachClearCookie(
        NextResponse.json({ error: err.message }, { status: err.status }),
      );
    }
    throw err;
  }

  let secret: string;
  try {
    secret = resolveTokenEncryptionSecret(tokenSecretFromEnv(env));
  } catch (err) {
    return attachClearCookie(
      NextResponse.json(
        {
          error:
            err instanceof Error
              ? err.message
              : "Token encryption secret not configured.",
        },
        { status: 500 },
      ),
    );
  }

  const url = new URL(request.url);
  const cookieState = getCookieValue(request.headers, GOOGLE_DOCS_OAUTH_COOKIE);
  let verifiedState: GoogleDocsOAuthState;
  try {
    verifiedState = verifySignedOAuthState({
      stateParam: url.searchParams.get("state"),
      cookieValue: cookieState,
      currentUserId: access.userId,
      currentKitchenId: access.kitchenId,
      secret,
      nowMs: nowMs(),
    });
  } catch (err) {
    const status = err instanceof OAuthHttpError ? err.status : 403;
    const message =
      err instanceof Error ? err.message : "Invalid OAuth state.";
    return attachClearCookie(NextResponse.json({ error: message }, { status }));
  }

  const returnTo = sanitizeReturnTo(verifiedState.returnTo);
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    return attachClearCookie(
      redirectWithQuery(origin, returnTo, "gdoc_error", "denied"),
    );
  }

  const code = url.searchParams.get("code")?.trim();
  if (!code || !isGoogleDocsOAuthConfigured(env)) {
    return attachClearCookie(
      redirectWithQuery(origin, returnTo, "gdoc_error", "exchange_failed"),
    );
  }

  let tokenRes: Response;
  try {
    tokenRes = await fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: `${origin}${CALLBACK_PATH}`,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    // Google unreachable or the 10 s timeout: the owner lands back on
    // Settings with the error shown, not on a bare 500 with the state cookie
    // left behind.
    console.warn(
      `Google Docs OAuth code exchange failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return attachClearCookie(
      redirectWithQuery(origin, returnTo, "gdoc_error", "exchange_failed"),
    );
  }

  const tokenPayload = (await tokenRes.json().catch(() => null)) as
    | {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      }
    | null;

  if (!tokenRes.ok || !tokenPayload?.access_token) {
    return attachClearCookie(
      redirectWithQuery(origin, returnTo, "gdoc_error", "exchange_failed"),
    );
  }

  const [existing] = await database
    .select({
      docId: kitchenGoogleDocLinks.docId,
      docTitle: kitchenGoogleDocLinks.docTitle,
      encryptedRefreshToken: kitchenGoogleDocLinks.encryptedRefreshToken,
      connectedEmail: kitchenGoogleDocLinks.connectedEmail,
    })
    .from(kitchenGoogleDocLinks)
    .where(eq(kitchenGoogleDocLinks.kitchenId, access.kitchenId))
    .limit(1);

  // The account that just consented, read before anything is kept from the
  // stored row.
  const consentedEmail = await fetchGoogleUserEmail(tokenPayload.access_token, fetchFn);

  // Google usually returns a refresh token with prompt=consent. When it
  // doesn't, the stored one is kept only if it belongs to the same Google
  // account: another account's refresh token would quietly switch the link
  // back to that account an hour later.
  // The stored one must also open under the current secret: after a secret
  // change it can't, and keeping it would report "connected" for a link the
  // next Refresh can't use.
  const sameAccount =
    consentedEmail !== null &&
    existing?.connectedEmail != null &&
    existing.connectedEmail.toLowerCase() === consentedEmail.toLowerCase();
  const encryptedAccessToken = encryptToken(tokenPayload.access_token, secret);
  const encryptedRefreshToken = tokenPayload.refresh_token
    ? encryptToken(tokenPayload.refresh_token, secret)
    : sameAccount && opensUnder(existing?.encryptedRefreshToken ?? null, secret)
      ? existing?.encryptedRefreshToken ?? null
      : null;

  if (!encryptedRefreshToken) {
    return attachClearCookie(
      redirectWithQuery(origin, returnTo, "gdoc_error", "missing_refresh_token"),
    );
  }

  const expiresInMs =
    Math.max(60, Number(tokenPayload.expires_in ?? 3600)) * 1000;
  const tokenExpiresAt = new Date(nowMs() + expiresInMs);

  // Only Google's answer names the Google account. The Sous sign-in email
  // may be a different account, and a later reconnect matches on this.
  const connectedEmail = consentedEmail;

  let docTitle: string | null = null;
  let lastSyncError: string | null = null;
  try {
    const doc = await fetchGoogleDoc(
      verifiedState.docId,
      tokenPayload.access_token,
      { authMode: "oauth", fetchFn },
    );
    docTitle = doc.docTitle;
  } catch (err) {
    lastSyncError =
      err instanceof Error
        ? err.message
        : "Connected Google account could not read the selected doc.";
  }

  // A title read now wins; failing that, the stored one only while it is
  // the same Doc's, never the previous Doc's.
  const titleToStore =
    docTitle ?? (existing?.docId === verifiedState.docId ? existing.docTitle : null);

  const now = new Date(nowMs());
  await database
    .insert(kitchenGoogleDocLinks)
    .values({
      kitchenId: access.kitchenId,
      docId: verifiedState.docId,
      docTitle: titleToStore,
      authMode: "oauth",
      encryptedAccessToken,
      encryptedRefreshToken,
      tokenExpiresAt,
      connectedEmail,
      lastSyncError,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: kitchenGoogleDocLinks.kitchenId,
      set: {
        docId: verifiedState.docId,
        docTitle: titleToStore,
        authMode: "oauth",
        encryptedAccessToken,
        encryptedRefreshToken,
        tokenExpiresAt,
        connectedEmail,
        lastSyncError,
        updatedAt: now,
      },
    });

  return attachClearCookie(
    redirectWithQuery(origin, returnTo, "gdoc", "connected"),
  );
}

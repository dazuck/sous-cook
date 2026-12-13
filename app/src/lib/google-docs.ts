import { sign as cryptoSign } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { kitchenGoogleDocLinks } from "../../drizzle/schema";
import type { LibraryTab } from "./hooks/types";
import { decryptToken, encryptToken, tokenSecretFromEnv } from "./kitchens/token-crypto";

export const GOOGLE_DOC_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;
export const GOOGLE_DOCS_READONLY_SCOPE =
  "https://www.googleapis.com/auth/documents.readonly";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_DOCS_API_BASE = "https://docs.googleapis.com/v1/documents";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const TOKEN_TIMEOUT_MS = 10_000;
const DOC_FETCH_TIMEOUT_MS = 20_000;
const TOKEN_REFRESH_BUFFER_MS = 60_000;

export type GoogleDocAuthMode = "service-account" | "oauth";

export interface ServiceAccountConfig {
  email: string;
  privateKey: string;
}

export interface AvailableGoogleDocModes {
  serviceAccountEmail: string | null;
  oauthAvailable: boolean;
}

interface DocsParagraphElement {
  textRun?: { content?: string };
  richLink?: { richLinkProperties?: { title?: string; uri?: string } };
  person?: { personProperties?: { name?: string; email?: string } };
  inlineObjectElement?: unknown;
  equation?: unknown;
  horizontalRule?: unknown;
}

interface DocsTableRow {
  tableCells?: Array<{
    content?: DocsStructuralElement[];
  }>;
}

interface DocsStructuralElement {
  paragraph?: {
    elements?: DocsParagraphElement[];
    positionedObjectIds?: string[];
  };
  table?: {
    tableRows?: DocsTableRow[];
  };
  tableOfContents?: {
    content?: DocsStructuralElement[];
  };
}

interface DocsDocumentTab {
  body?: {
    content?: DocsStructuralElement[];
  };
}

export interface RawGoogleDocsTab {
  tabProperties?: {
    tabId?: string;
    title?: string;
  };
  documentTab?: DocsDocumentTab;
  childTabs?: RawGoogleDocsTab[];
}

export interface RawGoogleDocsDocument {
  documentId?: string;
  title?: string;
  tabs?: RawGoogleDocsTab[];
  body?: {
    content?: DocsStructuralElement[];
  };
}

export class GoogleDocUnauthorizedError extends Error {
  constructor(message = "Google Docs access token was rejected (401).") {
    super(message);
    this.name = "GoogleDocUnauthorizedError";
  }
}

export class GoogleDocReconnectRequiredError extends Error {
  constructor(
    message = "Google Docs access expired or was revoked. Reconnect Google in Settings.",
  ) {
    super(message);
    this.name = "GoogleDocReconnectRequiredError";
  }
}

const serviceAccountTokenCache = new Map<
  string,
  { accessToken: string; expiresAtMs: number }
>();

/** Clears memoized service-account access tokens (used in unit tests). */
export function resetGoogleDocsTokenCacheForTests(): void {
  serviceAccountTokenCache.clear();
}

/**
 * Extracts and validates a Google Docs document ID from either a bare document
 * ID or a `docs.google.com/document/.../d/<id>` URL. Returns `null` if invalid.
 */
export function extractGoogleDocId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (GOOGLE_DOC_ID_RE.test(trimmed)) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    if (url.hostname !== "docs.google.com") {
      return null;
    }
    const match = url.pathname.match(
      /^\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,128})(?:\/|$)/,
    );
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function getServiceAccountConfig(
  env: Record<string, string | undefined> = process.env,
): ServiceAccountConfig | null {
  const email = env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  const rawKey = env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.trim();
  if (!email || !rawKey) return null;
  const privateKey = rawKey.replace(/\\n/g, "\n");
  return { email, privateKey };
}

export function isGoogleDocsOAuthConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  // Without a token secret the tokens could not be stored (connect would
  // answer 500), so oauth mode is not offered. Sign-in mode always has
  // BETTER_AUTH_SECRET; single-kitchen mode may not.
  return Boolean(
    env.GOOGLE_CLIENT_ID?.trim() &&
      env.GOOGLE_CLIENT_SECRET?.trim() &&
      tokenSecretFromEnv(env),
  );
}

export function getAvailableGoogleDocModes(
  env: Record<string, string | undefined> = process.env,
): AvailableGoogleDocModes {
  const sa = getServiceAccountConfig(env);
  return {
    serviceAccountEmail: sa?.email ?? null,
    oauthAvailable: isGoogleDocsOAuthConfigured(env),
  };
}

function stripBulletGlyph(line: string): string {
  return line.replace(/^\s*(?:[-*•●◦▪])\s+/, "");
}

function extractBodyContent(
  elements: DocsStructuralElement[] | undefined,
): { lines: string[]; nonText: boolean } {
  const lines: string[] = [];
  let nonText = false;

  if (!elements) {
    return { lines, nonText };
  }

  for (const el of elements) {
    if (el.paragraph?.positionedObjectIds?.length) {
      nonText = true;
    }
    if (el.paragraph?.elements) {
      let text = "";
      for (const pe of el.paragraph.elements) {
        if (pe.textRun?.content) {
          text += pe.textRun.content;
        } else if (pe.richLink?.richLinkProperties) {
          const title = pe.richLink.richLinkProperties.title?.trim();
          const uri = pe.richLink.richLinkProperties.uri?.trim();
          if (title) text += title;
          else if (uri) text += uri;
        } else if (pe.person?.personProperties?.name) {
          text += pe.person.personProperties.name.trim();
        }
        if (
          pe.inlineObjectElement !== undefined ||
          pe.equation !== undefined ||
          pe.horizontalRule !== undefined
        ) {
          nonText = true;
        }
      }
      // A soft line break (Shift+Enter) arrives as "\v" (U+000B) inside one
      // paragraph: it ends a line too, or a recipe typed that way reads as a
      // single line and is skipped.
      for (const rawLine of text.split(/\r?\n|\v/)) {
        const cleaned = stripBulletGlyph(rawLine).trim();
        if (cleaned) {
          lines.push(cleaned);
        }
      }
    }

    if (el.table?.tableRows) {
      for (const row of el.table.tableRows) {
        const cellTexts: string[] = [];
        for (const cell of row.tableCells ?? []) {
          const inner = extractBodyContent(cell.content);
          if (inner.nonText) nonText = true;
          const cellText = inner.lines.join(" ").trim();
          if (cellText) {
            cellTexts.push(cellText);
          }
        }
        if (cellTexts.length > 0) {
          lines.push(cellTexts.join(" | "));
        }
      }
    }

    if (el.tableOfContents?.content) {
      const inner = extractBodyContent(el.tableOfContents.content);
      if (inner.nonText) nonText = true;
      lines.push(...inner.lines);
    }
  }

  return { lines, nonText };
}

/**
 * Converts a Google Docs API `Tab` tree into the `LibraryTab` contract
 * consumed by `chunkRecipeTabs`.
 */
export function docsTabToLibraryTab(tab: RawGoogleDocsTab): LibraryTab {
  const title = tab.tabProperties?.title ?? "";
  const { lines, nonText } = extractBodyContent(tab.documentTab?.body?.content);
  const children = (tab.childTabs ?? []).map(docsTabToLibraryTab);
  return {
    title,
    lines,
    nonText,
    children,
  };
}

/**
 * Converts a full Google Docs API document payload into `LibraryTab[]` and
 * the document's title. Falls back to a single root tab if `tabs` is absent.
 */
export function docsDocumentToLibraryTabs(doc: RawGoogleDocsDocument): {
  docTitle: string | null;
  tabs: LibraryTab[];
} {
  const docTitle = doc.title?.trim() || null;
  if (Array.isArray(doc.tabs) && doc.tabs.length > 0) {
    return {
      docTitle,
      tabs: doc.tabs.map(docsTabToLibraryTab),
    };
  }
  if (doc.body?.content) {
    const { lines, nonText } = extractBodyContent(doc.body.content);
    return {
      docTitle,
      tabs: [
        {
          title: docTitle ?? "Recipes",
          lines,
          nonText,
          children: [],
        },
      ],
    };
  }
  return { docTitle, tabs: [] };
}

function buildServiceAccountAssertion(config: ServiceAccountConfig, nowSec: number): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
    "utf8",
  ).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      iss: config.email,
      scope: GOOGLE_DOCS_READONLY_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${header}.${claims}`;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput, "utf8"), config.privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

export async function getServiceAccountAccessToken(
  config: ServiceAccountConfig,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const cached = serviceAccountTokenCache.get(config.email);
  if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
    return cached.accessToken;
  }

  const assertion = buildServiceAccountAssertion(config, Math.floor(Date.now() / 1000));
  const response = await fetchFn(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });

  const payload = (await response.json().catch(() => null)) as
    | { access_token?: string; expires_in?: number; error?: string; error_description?: string }
    | null;
  if (!response.ok || !payload?.access_token) {
    const detail = payload?.error_description || payload?.error || `HTTP ${response.status}`;
    throw new Error(`Google service-account sign-in failed: ${detail}`);
  }

  const expiresInMs = Math.max(60, Number(payload.expires_in ?? 3600)) * 1000;
  serviceAccountTokenCache.set(config.email, {
    accessToken: payload.access_token,
    expiresAtMs: Date.now() + expiresInMs,
  });
  return payload.access_token;
}

export interface RefreshedGoogleOAuthTokens {
  accessToken: string;
  expiresAt: Date;
  refreshToken?: string;
}

export async function refreshGoogleDocsOAuthToken(
  refreshToken: string,
  fetchFn: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<RefreshedGoogleOAuthTokens> {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set for Google Docs OAuth.",
    );
  }

  const response = await fetchFn(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });

  const payload = (await response.json().catch(() => null)) as
    | {
        access_token?: string;
        expires_in?: number;
        refresh_token?: string;
        error?: string;
        error_description?: string;
      }
    | null;

  if (!response.ok || !payload?.access_token) {
    if (
      payload?.error === "invalid_grant" ||
      payload?.error === "unauthorized_client"
    ) {
      throw new GoogleDocReconnectRequiredError();
    }
    const detail = payload?.error_description || payload?.error || `HTTP ${response.status}`;
    throw new Error(`Could not refresh Google Docs token: ${detail}`);
  }

  const expiresInMs = Math.max(60, Number(payload.expires_in ?? 3600)) * 1000;
  return {
    accessToken: payload.access_token,
    expiresAt: new Date(Date.now() + expiresInMs),
    ...(payload.refresh_token ? { refreshToken: payload.refresh_token } : {}),
  };
}

export async function fetchGoogleUserEmail(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const res = await fetchFn(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { email?: string } | null;
    return data?.email?.trim() || null;
  } catch {
    return null;
  }
}

export async function fetchGoogleDoc(
  docId: string,
  accessToken: string,
  options: {
    authMode?: GoogleDocAuthMode;
    serviceAccountEmail?: string | null;
    fetchFn?: typeof fetch;
  } = {},
): Promise<{ docTitle: string | null; tabs: LibraryTab[] }> {
  const fetchFn = options.fetchFn ?? fetch;
  // Without suggestionsViewMode an editor's read inlines unaccepted
  // suggestions, deleted and inserted text side by side; the sync reads the
  // document as it stands, without them.
  const url = `${GOOGLE_DOCS_API_BASE}/${encodeURIComponent(docId)}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`;
  const response = await fetchFn(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(DOC_FETCH_TIMEOUT_MS),
  });

  if (response.status === 401) {
    throw new GoogleDocUnauthorizedError();
  }
  if (response.status === 403 || response.status === 404) {
    if (options.authMode === "service-account") {
      const target = options.serviceAccountEmail
        ? `Share the Google Doc (Viewer) with ${options.serviceAccountEmail}`
        : "Share the Google Doc (Viewer) with the server's service account";
      throw new Error(
        `Google Docs couldn't open that document (HTTP ${response.status}). ${target} and check the document ID.`,
      );
    }
    throw new Error(
      `Google Docs couldn't open that document (HTTP ${response.status}). Check that the Google account has access to the document.`,
    );
  }
  if (!response.ok) {
    throw new Error(`Google Docs API error (HTTP ${response.status}).`);
  }

  const rawDoc = (await response.json()) as RawGoogleDocsDocument;
  return docsDocumentToLibraryTabs(rawDoc);
}

export type KitchenGoogleDocLinkRow = typeof kitchenGoogleDocLinks.$inferSelect;

export interface LinkedGoogleDocReader {
  link: KitchenGoogleDocLinkRow;
  readTabsWithMeta: () => Promise<{ docTitle: string | null; tabs: LibraryTab[] }>;
}

/**
 * Resolves the linked Google Doc source for `kitchenId`, if one exists.
 * Returns `null` when the kitchen uses the default database-backed library.
 */
export async function getLinkedGoogleDocSource(
  kitchenId: string,
  database: typeof db = db,
  deps: { fetchFn?: typeof fetch; env?: Record<string, string | undefined> } = {},
): Promise<LinkedGoogleDocReader | null> {
  const fetchFn = deps.fetchFn ?? fetch;
  const env = deps.env ?? process.env;

  const [link] = await database
    .select()
    .from(kitchenGoogleDocLinks)
    .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenId))
    .limit(1);

  if (!link) {
    return null;
  }

  if (link.authMode === "service-account") {
    return {
      link,
      readTabsWithMeta: async () => {
        const config = getServiceAccountConfig(env);
        if (!config) {
          throw new Error(
            "This kitchen is linked in service-account mode, but GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY are not configured.",
          );
        }
        const token = await getServiceAccountAccessToken(config, fetchFn);
        return fetchGoogleDoc(link.docId, token, {
          authMode: "service-account",
          serviceAccountEmail: config.email,
          fetchFn,
        });
      },
    };
  }

  return {
    link,
    readTabsWithMeta: async () => {
      if (!link.encryptedRefreshToken && !link.encryptedAccessToken) {
        throw new GoogleDocReconnectRequiredError(
          "No Google authorization is saved for this doc yet. Connect Google in Settings.",
        );
      }

      const refreshToken = link.encryptedRefreshToken
        ? decryptToken(link.encryptedRefreshToken)
        : null;
      let accessToken = link.encryptedAccessToken
        ? decryptToken(link.encryptedAccessToken)
        : null;
      const isExpiring =
        !link.tokenExpiresAt ||
        link.tokenExpiresAt.getTime() - TOKEN_REFRESH_BUFFER_MS <= Date.now();

      const refreshAndPersist = async (): Promise<string> => {
        if (!refreshToken) {
          throw new GoogleDocReconnectRequiredError();
        }
        const refreshed = await refreshGoogleDocsOAuthToken(
          refreshToken,
          fetchFn,
          env,
        );
        await database
          .update(kitchenGoogleDocLinks)
          .set({
            encryptedAccessToken: encryptToken(refreshed.accessToken),
            tokenExpiresAt: refreshed.expiresAt,
            ...(refreshed.refreshToken
              ? { encryptedRefreshToken: encryptToken(refreshed.refreshToken) }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenId));
        return refreshed.accessToken;
      };

      if (!accessToken || isExpiring) {
        accessToken = await refreshAndPersist();
      }

      try {
        return await fetchGoogleDoc(link.docId, accessToken, {
          authMode: "oauth",
          fetchFn,
        });
      } catch (err) {
        if (err instanceof GoogleDocUnauthorizedError && refreshToken) {
          const fresh = await refreshAndPersist();
          return fetchGoogleDoc(link.docId, fresh, {
            authMode: "oauth",
            fetchFn,
          });
        }
        throw err;
      }
    },
  };
}

export async function recordGoogleDocSyncResult(
  kitchenId: string,
  outcome: { ok: true; docTitle: string | null } | { ok: false; error: string },
  database: typeof db = db,
): Promise<void> {
  const now = new Date();
  await database
    .update(kitchenGoogleDocLinks)
    .set(
      outcome.ok
        ? {
            lastSyncedAt: now,
            lastSyncError: null,
            ...(outcome.docTitle ? { docTitle: outcome.docTitle } : {}),
            updatedAt: now,
          }
        : {
            lastSyncError: outcome.error,
            updatedAt: now,
          },
    )
    .where(eq(kitchenGoogleDocLinks.kitchenId, kitchenId));
}

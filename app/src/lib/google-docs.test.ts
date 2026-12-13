import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  docsDocumentToLibraryTabs,
  extractGoogleDocId,
  fetchGoogleDoc,
  getAvailableGoogleDocModes,
  getServiceAccountAccessToken,
  GoogleDocReconnectRequiredError,
  GoogleDocUnauthorizedError,
  isGoogleDocsOAuthConfigured,
  refreshGoogleDocsOAuthToken,
  resetGoogleDocsTokenCacheForTests,
} from "./google-docs";
import { chunkRecipeTabs } from "./recipe-sync";

describe("google-docs", () => {
  afterEach(() => {
    resetGoogleDocsTokenCacheForTests();
  });

  it("extracts and validates document IDs from URLs and bare IDs", () => {
    expect(
      extractGoogleDocId(
        "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?tab=t.0",
      ),
    ).toBe("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(
      extractGoogleDocId(
        "https://docs.google.com/document/u/1/d/abcDEF_123456-789/view",
      ),
    ).toBe("abcDEF_123456-789");
    expect(extractGoogleDocId("1AbCdEfGhIjKlMnOpQrStUvWxYz")).toBe(
      "1AbCdEfGhIjKlMnOpQrStUvWxYz",
    );
    expect(extractGoogleDocId("https://evil.example.com/document/d/abcDEF123456")).toBeNull();
    expect(extractGoogleDocId("short")).toBeNull();
  });

  it("converts nested tabs, bullets, tables, and inline objects to LibraryTab", () => {
    const parsed = docsDocumentToLibraryTabs({
      title: "Household Recipes",
      tabs: [
        {
          tabProperties: { title: "mains" },
          documentTab: {
            body: {
              content: [{ paragraph: { elements: [{ textRun: { content: "Weeknight staples\n" } }] } }],
            },
          },
          childTabs: [
            {
              tabProperties: { title: "Lentil soup *" },
              documentTab: {
                body: {
                  content: [
                    { paragraph: { elements: [{ textRun: { content: "• 1 cup lentils\n- 2 carrots\n\n" } }] } },
                    {
                      table: {
                        tableRows: [
                          {
                            tableCells: [
                              { content: [{ paragraph: { elements: [{ textRun: { content: "Cook" } }] } }] },
                              { content: [{ paragraph: { elements: [{ textRun: { content: "25 min" } }] } }] },
                            ],
                          },
                        ],
                      },
                    },
                    {
                      paragraph: {
                        positionedObjectIds: ["float1"],
                        elements: [
                          { richLink: { richLinkProperties: { title: "Sauce guide", uri: "https://example.com" } } },
                          { textRun: { content: " — " } },
                          { person: { personProperties: { name: "Alex" } } },
                        ],
                      },
                    },
                  ],
                },
              },
              childTabs: [],
            },
          ],
        },
      ],
    });

    expect(parsed.docTitle).toBe("Household Recipes");
    expect(parsed.tabs).toEqual([
      {
        title: "mains",
        lines: ["Weeknight staples"],
        nonText: false,
        children: [
          {
            title: "Lentil soup *",
            lines: ["1 cup lentils", "2 carrots", "Cook | 25 min", "Sauce guide — Alex"],
            nonText: true,
            children: [],
          },
        ],
      },
    ]);
  });

  it("splits a paragraph on soft line breaks (Shift+Enter, \\v in the API) so a recipe typed that way still syncs", () => {
    // A recipe tab typed with Shift+Enter between lines: the Docs API returns
    // one paragraph whose text run holds vertical tabs (U+000B) and only one
    // closing newline. A soft break inside a table cell joins with a space.
    const parsed = docsDocumentToLibraryTabs({
      title: "Household Recipes",
      tabs: [
        {
          tabProperties: { title: "soups" },
          documentTab: { body: { content: [] } },
          childTabs: [
            {
              tabProperties: { title: "Tomato soup" },
              documentTab: {
                body: {
                  content: [
                    {
                      paragraph: {
                        elements: [
                          {
                            textRun: {
                              content:
                                "• 2 lb tomatoes\u000b- 1 onion\u000b\u000bSimmer 20 minutes.\u000bBlend and season.\n",
                            },
                          },
                        ],
                      },
                    },
                    {
                      table: {
                        tableRows: [
                          {
                            tableCells: [
                              { content: [{ paragraph: { elements: [{ textRun: { content: "1 cup\u000b(heaped)\n" } }] } }] },
                              { content: [{ paragraph: { elements: [{ textRun: { content: "stock\n" } }] } }] },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              childTabs: [],
            },
          ],
        },
      ],
    });

    const recipeTab = parsed.tabs[0]!.children[0]!;
    expect(recipeTab.lines).toEqual([
      "2 lb tomatoes",
      "1 onion",
      "Simmer 20 minutes.",
      "Blend and season.",
      "1 cup (heaped) | stock",
    ]);

    const { chunks, skipped } = chunkRecipeTabs(parsed.tabs);
    expect(skipped).toEqual([]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.rawText).toBe(
      "Tomato soup\n2 lb tomatoes\n1 onion\nSimmer 20 minutes.\nBlend and season.\n1 cup (heaped) | stock",
    );
  });

  it("offers oauth mode only when tokens could be encrypted", () => {
    const client = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" };
    // Single-kitchen mode needs no BETTER_AUTH_SECRET; without a token secret
    // the connect would answer 500, so the mode isn't offered.
    expect(isGoogleDocsOAuthConfigured(client)).toBe(false);
    expect(getAvailableGoogleDocModes(client).oauthAvailable).toBe(false);
    expect(isGoogleDocsOAuthConfigured({ ...client, GOOGLE_DOCS_TOKEN_SECRET: "  " })).toBe(false);
    expect(isGoogleDocsOAuthConfigured({ ...client, BETTER_AUTH_SECRET: "b".repeat(32) })).toBe(true);
    expect(
      isGoogleDocsOAuthConfigured({ ...client, GOOGLE_DOCS_TOKEN_SECRET: "", BETTER_AUTH_SECRET: "b".repeat(32) }),
    ).toBe(true);
    expect(isGoogleDocsOAuthConfigured({ GOOGLE_CLIENT_ID: "id", GOOGLE_DOCS_TOKEN_SECRET: "s" })).toBe(false);
  });

  it("asks the Docs API for the document without suggestions, in both modes", async () => {
    // An editor's default view inlines unaccepted suggestions: the deleted
    // and inserted text both arrive as text runs ("1 cup2 cups").
    for (const authMode of ["oauth", "service-account"] as const) {
      const fetchFn = vi.fn(async () =>
        new Response(JSON.stringify({ title: "Book", tabs: [] }), { status: 200 }),
      );
      await fetchGoogleDoc("1AbCdEfGhIjKlMnOpQrStUvWxYz", "token", {
        authMode,
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      const requested = new URL(String((fetchFn.mock.calls[0] as unknown[])[0]));
      expect(requested.searchParams.get("includeTabsContent")).toBe("true");
      expect(requested.searchParams.get("suggestionsViewMode")).toBe("PREVIEW_WITHOUT_SUGGESTIONS");
    }
  });

  it("signs a JWT and caches service-account access tokens until near expiry", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: "sa-token-1", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const cfg = { email: "sous-reader@example.com", privateKey };
    const token1 = await getServiceAccountAccessToken(cfg, fetchMock as unknown as typeof fetch);
    const token2 = await getServiceAccountAccessToken(cfg, fetchMock as unknown as typeof fetch);

    expect(token1).toBe("sa-token-1");
    expect(token2).toBe("sa-token-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps revoked refresh tokens to GoogleDocReconnectRequiredError and 401 reads to GoogleDocUnauthorizedError", async () => {
    const revokedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    await expect(
      refreshGoogleDocsOAuthToken("1//revoked", revokedFetch as unknown as typeof fetch, {
        GOOGLE_CLIENT_ID: "cid",
        GOOGLE_CLIENT_SECRET: "csecret",
      }),
    ).rejects.toBeInstanceOf(GoogleDocReconnectRequiredError);

    const unauthFetch = vi.fn(async () => new Response("Unauthorized", { status: 401 }));
    await expect(
      fetchGoogleDoc("1AbCdEfGhIjKlMnOpQrStUvWxYz", "expired-token", {
        fetchFn: unauthFetch as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(GoogleDocUnauthorizedError);
  });
});

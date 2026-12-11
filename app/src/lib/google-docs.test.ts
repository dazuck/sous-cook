import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  docsDocumentToLibraryTabs,
  extractGoogleDocId,
  fetchGoogleDoc,
  getServiceAccountAccessToken,
  GoogleDocReconnectRequiredError,
  GoogleDocUnauthorizedError,
  refreshGoogleDocsOAuthToken,
  resetGoogleDocsTokenCacheForTests,
} from "./google-docs";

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

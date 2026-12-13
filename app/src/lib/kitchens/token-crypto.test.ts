import { afterEach, describe, expect, it } from "vitest";
import {
  decryptToken,
  encryptToken,
  resolveTokenEncryptionSecret,
  tokenSecretFromEnv,
} from "./token-crypto";

describe("token-crypto", () => {
  const origTokenSecret = process.env.GOOGLE_DOCS_TOKEN_SECRET;
  const origAuthSecret = process.env.BETTER_AUTH_SECRET;

  afterEach(() => {
    if (origTokenSecret === undefined) {
      delete process.env.GOOGLE_DOCS_TOKEN_SECRET;
    } else {
      process.env.GOOGLE_DOCS_TOKEN_SECRET = origTokenSecret;
    }
    if (origAuthSecret === undefined) {
      delete process.env.BETTER_AUTH_SECRET;
    } else {
      process.env.BETTER_AUTH_SECRET = origAuthSecret;
    }
  });

  it("round-trips a token and uses a fresh random IV per encryption", () => {
    const secret = "test-master-secret-value-at-least-32-chars";
    const plaintext = "1//0test-refresh-token-value";
    const first = encryptToken(plaintext, secret);
    const second = encryptToken(plaintext, secret);

    expect(first).not.toBe(second);
    expect(first.startsWith("v1:")).toBe(true);
    expect(decryptToken(first, secret)).toBe(plaintext);
    expect(decryptToken(second, secret)).toBe(plaintext);
  });

  it("rejects tampered ciphertext or wrong secret", () => {
    const secret = "test-master-secret-value-at-least-32-chars";
    const encrypted = encryptToken("secret-access-token", secret);
    const parts = encrypted.split(":");
    const rawData = Buffer.from(parts[3]!, "base64url");
    rawData[0] = rawData[0]! ^ 0xff;
    const tampered = [parts[0], parts[1], parts[2], rawData.toString("base64url")].join(":");

    expect(() => decryptToken(tampered, secret)).toThrow();
    expect(() => decryptToken(encrypted, "different-secret-value")).toThrow();
    expect(() => decryptToken("v2:aa:bb:cc", secret)).toThrow();
  });

  it("prefers GOOGLE_DOCS_TOKEN_SECRET over BETTER_AUTH_SECRET and fails loudly if neither is set", () => {
    delete process.env.GOOGLE_DOCS_TOKEN_SECRET;
    delete process.env.BETTER_AUTH_SECRET;
    expect(() => resolveTokenEncryptionSecret()).toThrow(
      /GOOGLE_DOCS_TOKEN_SECRET or BETTER_AUTH_SECRET/,
    );

    process.env.BETTER_AUTH_SECRET = "auth-fallback-secret";
    expect(resolveTokenEncryptionSecret()).toBe("auth-fallback-secret");

    process.env.GOOGLE_DOCS_TOKEN_SECRET = "dedicated-docs-secret";
    expect(resolveTokenEncryptionSecret()).toBe("dedicated-docs-secret");
  });

  it("treats a blank GOOGLE_DOCS_TOKEN_SECRET as unset and falls back to BETTER_AUTH_SECRET", () => {
    // A variable added with no value (an empty line in an env file, or an
    // empty value on the host) must not hide the fallback.
    process.env.BETTER_AUTH_SECRET = "auth-fallback-secret";
    for (const blank of ["", "   "]) {
      process.env.GOOGLE_DOCS_TOKEN_SECRET = blank;
      expect(resolveTokenEncryptionSecret()).toBe("auth-fallback-secret");
      expect(resolveTokenEncryptionSecret(blank)).toBe("auth-fallback-secret");
      expect(
        tokenSecretFromEnv({ GOOGLE_DOCS_TOKEN_SECRET: blank, BETTER_AUTH_SECRET: "from-env" }),
      ).toBe("from-env");
    }
    expect(tokenSecretFromEnv({ GOOGLE_DOCS_TOKEN_SECRET: " ", BETTER_AUTH_SECRET: "" })).toBeNull();
    expect(tokenSecretFromEnv({})).toBeNull();
  });
});

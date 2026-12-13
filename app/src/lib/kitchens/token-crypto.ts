import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const KEY_BYTES = 32;
const HKDF_SALT = "sous-google-docs-tokens-v1";
const HKDF_INFO = "aes-256-gcm-key";

/**
 * The token secret an environment gives: `GOOGLE_DOCS_TOKEN_SECRET`, else
 * `BETTER_AUTH_SECRET`. A blank value counts as unset, so a variable added
 * with no value never hides the fallback. `null` when neither is set.
 */
export function tokenSecretFromEnv(
  env: Record<string, string | undefined> = process.env,
): string | null {
  for (const value of [env.GOOGLE_DOCS_TOKEN_SECRET, env.BETTER_AUTH_SECRET]) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/**
 * Resolves the secret used to derive per-application encryption keys for
 * kitchen-linked Google OAuth tokens. Prefers `GOOGLE_DOCS_TOKEN_SECRET`,
 * falling back to `BETTER_AUTH_SECRET` when deployed with sign-in.
 */
export function resolveTokenEncryptionSecret(explicit?: string | null): string {
  const secret = explicit?.trim() || tokenSecretFromEnv();
  if (!secret) {
    throw new Error(
      "GOOGLE_DOCS_TOKEN_SECRET or BETTER_AUTH_SECRET must be set to encrypt linked Google Docs tokens.",
    );
  }
  return secret;
}

function deriveKey(masterSecret: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", masterSecret, HKDF_SALT, HKDF_INFO, KEY_BYTES),
  );
}

/**
 * Encrypts a sensitive token string using AES-256-GCM with an HKDF-SHA256 key.
 * Format: `v1:<ivBase64Url>:<authTagBase64Url>:<ciphertextBase64Url>`.
 */
export function encryptToken(plaintext: string, explicitSecret?: string): string {
  const key = deriveKey(resolveTokenEncryptionSecret(explicitSecret));
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

/**
 * Decrypts a token serialized by `encryptToken`. Rejects malformed payloads,
 * unknown versions, tampered ciphertext, or mismatched keys.
 */
export function decryptToken(payload: string, explicitSecret?: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Invalid encrypted token payload format.");
  }
  const [, ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error("Incomplete encrypted token payload.");
  }
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const data = Buffer.from(dataB64, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Invalid encrypted token nonce or authentication tag.");
  }
  const key = deriveKey(resolveTokenEncryptionSecret(explicitSecret));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

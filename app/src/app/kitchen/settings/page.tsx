"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { BorrowedPage } from "@/components/kitchen/BorrowedPage";
import { FeedbackTrigger } from "@/components/kitchen/FeedbackDialog";
import { EDGE_X } from "@/components/kitchen/cook-edge";
import {
  ACTION,
  ACTION_AT_REST,
  FOCUS,
  FOOT_FILL,
  FOOT_FILL_WAITS,
} from "@/components/kitchen/control-style";
import { LABEL } from "@/components/kitchen/KitchenHome";
import { useSignInMode } from "@/components/kitchen/SignInMode";
import { trpc } from "@/lib/trpc";

const ABOUT_LIMIT = 2000;
const TOKEN_LABEL_LIMIT = 80;
const MAX_LIVE_TOKENS = 10;

interface CreatedTokenBanner {
  id: string;
  label: string;
  token: string;
}

function formatTokenDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function SendingTokensSection() {
  const tokenLabelId = useId();
  const utils = trpc.useUtils();
  const tokensQuery = trpc.listKitchenWebhookTokens.useQuery();
  const [labelDraft, setLabelDraft] = useState("");
  const [createdBanner, setCreatedBanner] = useState<CreatedTokenBanner | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [tokenFeedback, setTokenFeedback] = useState<{
    text: string;
    isError: boolean;
  } | null>(null);

  const createToken = trpc.createKitchenWebhookToken.useMutation({
    onSuccess: (created) => {
      setLabelDraft("");
      setCopyFeedback(null);
      setTokenFeedback(null);
      setCreatedBanner({
        id: created.id,
        label: created.label,
        token: created.token,
      });
      void utils.listKitchenWebhookTokens.invalidate();
    },
    onError: (err) => {
      setTokenFeedback({
        text: err.message || "Could not make token.",
        isError: true,
      });
    },
  });

  const revokeToken = trpc.revokeKitchenWebhookToken.useMutation({
    onSuccess: (revoked) => {
      setCreatedBanner((current) =>
        current && current.id === revoked.id ? null : current,
      );
      setTokenFeedback({
        text: `Revoked "${revoked.label}".`,
        isError: false,
      });
      void utils.listKitchenWebhookTokens.invalidate();
    },
    onError: (err) => {
      setTokenFeedback({
        text: err.message || "Could not revoke token.",
        isError: true,
      });
    },
  });

  const tokens = tokensQuery.data ?? [];
  const atLimit = tokens.length >= MAX_LIVE_TOKENS;
  const trimmedLabel = labelDraft.trim();

  const onCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedLabel || atLimit || createToken.isPending) return;
    setTokenFeedback(null);
    createToken.mutate({ label: trimmedLabel });
  };

  const onCopy = async () => {
    if (!createdBanner) return;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setCopyFeedback("Select and copy the token above.");
        return;
      }
      await navigator.clipboard.writeText(createdBanner.token);
      setCopyFeedback("Copied.");
    } catch {
      setCopyFeedback("Select and copy the token above.");
    }
  };

  return (
    <section
      aria-labelledby="sending-tokens-heading"
      className="mt-[var(--space-8)] border-t border-ink/[.11] pt-[var(--space-6)]"
    >
      <h2
        id="sending-tokens-heading"
        className="font-[family-name:var(--font-display)] text-[length:var(--type-chip)] leading-tight font-normal text-ink [font-synthesis:none]"
      >
        Sending tokens
      </h2>
      <p className={`mt-[var(--space-2)] ${LABEL} leading-[1.35]`}>
        Let another program or assistant send recipes to this kitchen. Each token is shown once when you make it. Up to {MAX_LIVE_TOKENS} live tokens per kitchen.
      </p>

      <form onSubmit={onCreate} className="mt-[var(--space-4)] flex flex-wrap items-center gap-[var(--space-3)]">
        <label htmlFor={tokenLabelId} className="sr-only">
          Token label
        </label>
        <input
          id={tokenLabelId}
          type="text"
          data-holds-keys
          aria-label="Token label"
          maxLength={TOKEN_LABEL_LIMIT}
          value={labelDraft}
          disabled={atLimit || createToken.isPending}
          onChange={(e) => {
            setLabelDraft(e.target.value);
            setTokenFeedback(null);
          }}
          placeholder="For example: Kitchen assistant"
          className={`h-[var(--target)] min-w-[min(100%,calc(320*var(--cpx)))] flex-1 rounded-[var(--radius-2)] border border-ink/[.2] bg-transparent px-[calc(16*var(--cpx))] font-[family-name:var(--font-text)] text-[length:var(--type-meta)] font-medium text-ink placeholder:text-ink-soft ${FOCUS}`}
        />

        <button
          type="submit"
          disabled={createToken.isPending || trimmedLabel.length === 0 || atLimit}
          aria-disabled={createToken.isPending || trimmedLabel.length === 0 || atLimit}
          className={`${FOOT_FILL} px-[calc(28*var(--cpx))] ${
            createToken.isPending || trimmedLabel.length === 0 || atLimit
              ? FOOT_FILL_WAITS
              : "bg-ember text-paper"
          }`}
        >
          {createToken.isPending ? "Making…" : "Make token"}
        </button>
      </form>

      {atLimit && (
        <p className={`mt-[var(--space-3)] ${LABEL} leading-[1.35]`}>
          You have {MAX_LIVE_TOKENS} live tokens. Revoke one before making another.
        </p>
      )}

      {createdBanner && (
        <div
          data-webhook-token-reveal
          className="mt-[var(--space-4)] rounded-[var(--radius-2)] border border-ink/[.2] p-[var(--space-4)]"
        >
          <p className="text-[length:var(--type-meta)] font-semibold text-ink">
            Token made for &ldquo;{createdBanner.label}&rdquo;
          </p>
          <p className={`mt-[var(--space-1)] ${LABEL} leading-[1.35]`}>
            Save this token now. You will not be able to see it again.
          </p>
          <code
            data-webhook-token-value
            className="mt-[var(--space-3)] block overflow-x-auto rounded-[var(--radius-1)] border border-ink/[.14] px-[calc(12*var(--cpx))] py-[calc(10*var(--cpx))] font-mono text-[length:var(--type-meta)] text-ink select-all"
          >
            {createdBanner.token}
          </code>
          <div className="mt-[var(--space-3)] flex flex-wrap items-center gap-[var(--space-3)]">
            <button
              type="button"
              onClick={onCopy}
              className={`${ACTION} ${ACTION_AT_REST}`}
            >
              Copy token
            </button>
            <button
              type="button"
              onClick={() => {
                setCreatedBanner(null);
                setCopyFeedback(null);
              }}
              className={`${ACTION} ${ACTION_AT_REST}`}
            >
              Done
            </button>
            {copyFeedback && (
              <span className={LABEL}>{copyFeedback}</span>
            )}
          </div>
        </div>
      )}

      {tokenFeedback && (
        <p
          role="status"
          className={`mt-[var(--space-3)] text-[length:var(--type-meta)] font-medium ${
            tokenFeedback.isError ? "text-ink" : "text-ink-soft"
          }`}
        >
          {tokenFeedback.text}
        </p>
      )}

      <div className="mt-[var(--space-5)]">
        {tokensQuery.error ? (
          <p role="status" className={LABEL}>
            Could not load sending tokens just now.
          </p>
        ) : !tokensQuery.data ? (
          <p role="status" className={LABEL}>
            Loading sending tokens…
          </p>
        ) : (
          <>
            <p className={LABEL}>
              Live tokens ({tokens.length} of {MAX_LIVE_TOKENS})
            </p>
            {tokens.length === 0 ? (
              <p className={`mt-[var(--space-3)] ${LABEL}`}>
                No live tokens yet.
              </p>
            ) : (
              <ul aria-label="Sending tokens" className="mt-[var(--space-3)]">
                {tokens.map((t) => (
                  <li
                    key={t.id}
                    data-webhook-token={t.id}
                    className="flex flex-wrap items-center justify-between gap-[var(--space-3)] border-t border-ink/[.11] py-[var(--space-4)]"
                  >
                    <div>
                      <p className="text-[length:var(--type-meta)] font-semibold text-ink">
                        {t.label}
                      </p>
                      <p className={`mt-[var(--space-1)] ${LABEL}`}>
                        Made {formatTokenDate(t.createdAt)} · Last used{" "}
                        {t.lastUsedAt ? formatTokenDate(t.lastUsedAt) : "never"}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Revoke ${t.label}`}
                      disabled={revokeToken.isPending}
                      onClick={() => {
                        setTokenFeedback(null);
                        revokeToken.mutate({ id: t.id });
                      }}
                      className={`${ACTION} ${ACTION_AT_REST}`}
                    >
                      Revoke
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function GoogleDocErrorBannerMessage(code: string): string {
  switch (code) {
    case "oauth_not_configured":
      return "Google OAuth is not configured on this server.";
    case "invalid_doc":
      return "Enter a valid Google Docs URL or document ID first.";
    case "denied":
      return "Google sign-in was cancelled before granting read access.";
    case "missing_refresh_token":
      return "Google did not return offline access. Try connecting again.";
    default:
      return "Could not connect that Google account just now.";
  }
}

function readInitialGoogleDocFeedback(): {
  text: string;
  isError: boolean;
} | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get("gdoc") === "connected") {
    return { text: "Google account connected.", isError: false };
  }
  const errorCode = params.get("gdoc_error");
  if (errorCode) {
    return { text: GoogleDocErrorBannerMessage(errorCode), isError: true };
  }
  return null;
}

function LinkedGoogleDocSection() {
  const docFieldId = useId();
  const utils = trpc.useUtils();
  const query = trpc.getGoogleDocLink.useQuery();
  const [docInput, setDocInput] = useState<string | null>(null);
  const [modeChoice, setModeChoice] = useState<"service-account" | "oauth" | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(
    () => readInitialGoogleDocFeedback(),
  );

  const saveLink = trpc.saveGoogleDocLink.useMutation({
    onSuccess: (res) => {
      if (res.connectUrl) {
        window.location.assign(res.connectUrl);
        return;
      }
      setFeedback({
        text: res.docTitle ? `Linked "${res.docTitle}".` : "Linked Google Doc.",
        isError: false,
      });
      void utils.getGoogleDocLink.invalidate();
      void utils.getShelf.invalidate();
    },
    onError: (err) => {
      setFeedback({
        text: err.message || "Could not link that Google Doc.",
        isError: true,
      });
    },
  });

  const unlink = trpc.unlinkGoogleDoc.useMutation({
    onSuccess: () => {
      setDocInput("");
      setFeedback({
        text: "Unlinked Google Doc. Saved recipes remain on the shelf.",
        isError: false,
      });
      void utils.getGoogleDocLink.invalidate();
    },
    onError: (err) => {
      setFeedback({
        text: err.message || "Could not unlink Google Doc.",
        isError: true,
      });
    },
  });

  const data = query.data;
  const link = data?.link ?? null;
  const serviceAccountEmail = data?.modes.serviceAccountEmail ?? null;
  const oauthAvailable = data?.modes.oauthAvailable ?? false;
  const hasAnyMode = Boolean(serviceAccountEmail) || oauthAvailable;

  const effectiveMode: "service-account" | "oauth" =
    modeChoice ??
    link?.authMode ??
    (serviceAccountEmail ? "service-account" : "oauth");
  const docValue = docInput ?? link?.docId ?? "";

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!docValue.trim() || saveLink.isPending) return;
    setFeedback(null);
    saveLink.mutate({ doc: docValue.trim(), authMode: effectiveMode });
  };

  return (
    <section
      data-google-doc-settings
      aria-labelledby="google-doc-settings-heading"
      className="mt-[var(--space-7)] border-t border-ink/[.11] pt-[var(--space-6)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[var(--space-3)]">
        <h2
          id="google-doc-settings-heading"
          className="font-[family-name:var(--font-display)] text-[length:var(--type-chip)] leading-tight font-normal text-ink [font-synthesis:none]"
        >
          Linked Google Doc
        </h2>
        {link && (
          <Link
            href="/kitchen/cookpacks/household-book"
            className={`${ACTION} ${ACTION_AT_REST}`}
          >
            Open Household Book
          </Link>
        )}
      </div>
      <p className={`mt-[var(--space-2)] ${LABEL} leading-[1.35]`}>
        Optional one-way read from a tabbed Google Doc into this kitchen&apos;s Household Book when you tap Refresh.
      </p>

      {link && (
        <div className="mt-[var(--space-4)] border-t border-ink/[.11] pt-[var(--space-4)]">
          <p className="text-[length:var(--type-meta)] font-semibold text-ink">
            {link.docTitle ? `${link.docTitle} (${link.docId})` : link.docId}
          </p>
          <p className={`mt-[var(--space-1)] ${LABEL} leading-[1.35]`}>
            {link.authMode === "oauth"
              ? link.connectedEmail
                ? `Connected via Google (${link.connectedEmail})`
                : "Connected via personal Google account"
              : "Shared with service account"}
            {link.lastSyncedAt ? ` · Last synced ${formatTokenDate(link.lastSyncedAt)}` : ""}
          </p>
          {link.lastSyncError && (
            <p role="status" className="mt-[var(--space-2)] text-[length:var(--type-meta)] font-medium text-ink">
              Last sync trouble: {link.lastSyncError}
            </p>
          )}
          <div className="mt-[var(--space-3)] flex flex-wrap items-center gap-[var(--space-3)]">
            {link.authMode === "oauth" && oauthAvailable && (
              <a
                href={`/api/kitchen/google-docs/connect?returnTo=${encodeURIComponent("/kitchen/settings")}`}
                className={`${ACTION} ${ACTION_AT_REST}`}
              >
                {link.needsReconnect ? "Reconnect Google" : "Reauthorize Google"}
              </a>
            )}
            <button
              type="button"
              data-unlink-google-doc
              disabled={unlink.isPending}
              onClick={() => unlink.mutate()}
              className={`${ACTION} ${ACTION_AT_REST}`}
            >
              {unlink.isPending ? "Unlinking…" : "Unlink"}
            </button>
          </div>
        </div>
      )}

      {!data ? (
        // Until the link and the server's modes arrive, say so: "nothing is
        // configured" would be wrong while loading or after a failed load.
        <p role={query.error ? "status" : undefined} className={`mt-[var(--space-4)] ${LABEL} leading-[1.35]`}>
          {query.error
            ? `Couldn't load the linked Google Doc: ${query.error.message}`
            : "Loading…"}
        </p>
      ) : !hasAnyMode ? (
        <p className={`mt-[var(--space-4)] ${LABEL} leading-[1.35]`}>
          No Google Doc credentials are configured on this server. Set GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY, or the Google OAuth variables, to enable linking.
        </p>
      ) : (
        <form onSubmit={onSubmit} className="mt-[var(--space-4)] flex flex-col gap-[var(--space-3)]">
          <div>
            <label htmlFor={docFieldId} className={`block ${LABEL}`}>
              Google Doc URL or document ID
            </label>
            <input
              id={docFieldId}
              type="text"
              data-holds-keys
              value={docValue}
              onChange={(e) => {
                setDocInput(e.target.value);
                setFeedback(null);
              }}
              placeholder="https://docs.google.com/document/d/..."
              className={`mt-[var(--space-2)] min-h-[var(--tap-min)] w-full rounded-[var(--radius-2)] border border-ink/[.2] bg-transparent px-[var(--space-4)] font-[family-name:var(--font-text)] text-[length:var(--type-meta)] font-medium text-ink placeholder:text-ink-soft ${FOCUS}`}
            />
          </div>

          <div className="flex flex-wrap items-center gap-[var(--space-4)]">
            {serviceAccountEmail && (
              <label className="flex items-center gap-[var(--space-2)] text-[length:var(--type-meta)] font-medium text-ink">
                <input
                  type="radio"
                  name="gdoc-auth-mode"
                  checked={effectiveMode === "service-account"}
                  onChange={() => setModeChoice("service-account")}
                />
                <span>Service account share</span>
              </label>
            )}
            {oauthAvailable && (
              <label className="flex items-center gap-[var(--space-2)] text-[length:var(--type-meta)] font-medium text-ink">
                <input
                  type="radio"
                  name="gdoc-auth-mode"
                  checked={effectiveMode === "oauth"}
                  onChange={() => setModeChoice("oauth")}
                />
                <span>Personal Google account (read-only)</span>
              </label>
            )}
          </div>

          {effectiveMode === "service-account" && serviceAccountEmail && (
            <p className={`${LABEL} leading-[1.35]`}>
              Share your Google Doc (Viewer access) with{" "}
              <code className="font-[family-name:var(--font-mono)] text-ink">
                {serviceAccountEmail}
              </code>
              .
            </p>
          )}

          <div>
            <button
              type="submit"
              data-save-google-doc
              disabled={saveLink.isPending || docValue.trim() === ""}
              className={`${ACTION} ${ACTION_AT_REST} disabled:opacity-50`}
            >
              {saveLink.isPending
                ? "Checking…"
                : effectiveMode === "oauth"
                  ? "Connect Google account"
                  : "Save & verify doc"}
            </button>
          </div>
        </form>
      )}

      {feedback && (
        <p
          role="status"
          className={`mt-[var(--space-3)] text-[length:var(--type-meta)] font-medium ${
            feedback.isError ? "text-ink" : "text-ink-soft"
          }`}
        >
          {feedback.text}
        </p>
      )}
    </section>
  );
}

function CollectionsSection() {
  const authoring = trpc.getCollectionAuthoringInfo.useQuery();
  const owned = authoring.data?.ownedCollections ?? [];

  return (
    <section
      aria-labelledby="collections-heading"
      className="mt-[var(--space-8)] border-t border-ink/[.11] pt-[var(--space-6)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[var(--space-3)]">
        <h2
          id="collections-heading"
          className="font-[family-name:var(--font-display)] text-[length:var(--type-chip)] leading-tight font-normal text-ink [font-synthesis:none]"
        >
          Collections
        </h2>
        <Link
          href="/kitchen/cookpacks/new"
          data-settings-add-collection
          className={`${ACTION} ${ACTION_AT_REST}`}
        >
          Add a collection
        </Link>
      </div>
      <p className={`mt-[var(--space-2)] ${LABEL} leading-[1.35]`}>
        Turn your own recipes into cookpacks with your own model key, local Ollama, or chat app.
      </p>

      <div className="mt-[var(--space-4)]">
        {authoring.error ? (
          <p role="status" className={LABEL}>
            Could not load collections just now.
          </p>
        ) : !authoring.data ? (
          <p role="status" className={LABEL}>
            Loading collections…
          </p>
        ) : owned.length === 0 ? (
          <p className={LABEL}>No custom collections yet.</p>
        ) : (
          <ul aria-label="Owned collections">
            {owned.map((c) => (
              <li
                key={c.packId}
                className="flex flex-wrap items-center justify-between gap-[var(--space-3)] border-t border-ink/[.11] py-[var(--space-4)]"
              >
                <div>
                  <Link
                    href={`/kitchen/cookpacks/${encodeURIComponent(c.packId)}`}
                    className="text-[length:var(--type-meta)] font-semibold text-ink underline decoration-ink/[.25] underline-offset-4"
                  >
                    {c.title}
                  </Link>
                  <p className={`mt-[var(--space-1)] ${LABEL}`}>
                    {c.creator} · {c.recipes} {c.recipes === 1 ? "recipe" : "recipes"}
                  </p>
                </div>
                <Link
                  href={`/kitchen/cookpacks/new?edit=${encodeURIComponent(c.packId)}`}
                  className={`${ACTION} ${ACTION_AT_REST}`}
                >
                  Update
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function CircleSection({
  circleName,
  members,
  isOwner,
}: {
  circleName: string | null;
  members: Array<{ kitchenId: string; name: string; isSelf: boolean }>;
  isOwner: boolean;
}) {
  const utils = trpc.useUtils();
  const [confirming, setConfirming] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const leave = trpc.leaveCircle.useMutation({
    onSuccess: () => {
      setConfirming(false);
      setErrorText(null);
      void utils.getCircleOverview.invalidate();
      void utils.getCircleDishes.invalidate();
    },
    onError: (err) => {
      setErrorText(err.message || "Could not leave the circle just now.");
    },
  });

  return (
    <section
      data-circle-settings
      aria-labelledby="circle-settings-heading"
      className="mt-[var(--space-7)] border-t border-ink/[.11] pt-[var(--space-6)]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-[var(--space-3)]">
        <h2
          id="circle-settings-heading"
          className="font-[family-name:var(--font-display)] text-[length:var(--type-chip)] leading-tight font-normal text-ink [font-synthesis:none]"
        >
          Circle
        </h2>
        <Link href="/kitchen/circle" className={`${ACTION} ${ACTION_AT_REST}`}>
          Friends&apos; kitchens
        </Link>
      </div>
      <p className="mt-[var(--space-2)] text-[length:var(--type-meta)] font-medium text-ink">
        {circleName ?? "Your circle"}
      </p>
      <p className={`mt-[var(--space-1)] ${LABEL} leading-[1.35]`}>
        {members
          .map((m) => (m.isSelf ? `${m.name} (this kitchen)` : m.name))
          .join(" · ")}
      </p>

      {isOwner && (
        <div className="mt-[var(--space-4)]">
          {!confirming ? (
            <button
              type="button"
              data-leave-circle
              onClick={() => {
                setConfirming(true);
                setErrorText(null);
              }}
              className={`${ACTION} ${ACTION_AT_REST}`}
            >
              Leave circle
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-[var(--space-3)]">
              <p className={LABEL}>
                Leave {circleName ?? "this circle"}? Friends in this circle will stop seeing your recent dishes.
              </p>
              <button
                type="button"
                data-confirm-leave-circle
                disabled={leave.isPending}
                onClick={() => leave.mutate()}
                className={`${ACTION} ${ACTION_AT_REST}`}
              >
                {leave.isPending ? "Leaving…" : "Confirm leave"}
              </button>
              <button
                type="button"
                disabled={leave.isPending}
                onClick={() => setConfirming(false)}
                className={`${ACTION} ${ACTION_AT_REST}`}
              >
                Cancel
              </button>
            </div>
          )}
          {errorText && (
            <p role="status" className="mt-[var(--space-2)] text-[length:var(--type-meta)] font-medium text-ink">
              {errorText}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Kitchen settings page (`/kitchen/settings`), reached from the home rail's
 * names panel. Holds the per-kitchen "About my kitchen" text sent to Ask Sous,
 * kitchen collections, and, for kitchen owners in sign-in mode, webhook tokens.
 */
export default function KitchenSettingsPage() {
  const fieldId = useId();
  const signInMode = useSignInMode();
  const utils = trpc.useUtils();
  const settings = trpc.getKitchenSettings.useQuery();
  const [draft, setDraft] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  const save = trpc.updateKitchenAbout.useMutation({
    onSuccess: (updated) => {
      setDraft(updated.about);
      setStatusText("Saved.");
      setIsError(false);
      void utils.getKitchenSettings.invalidate();
    },
    onError: (err) => {
      setStatusText(err.message || "Could not save settings.");
      setIsError(true);
    },
  });
  const circleOverview = trpc.getCircleOverview.useQuery(undefined, {
    enabled: signInMode,
  });

  const about = draft ?? settings.data?.about ?? "";
  const charCount = [...about].length;
  const overLimit = charCount > ABOUT_LIMIT;
  const canManageTokens =
    signInMode && settings.data?.memberRole === "owner";
  const canManageCollections =
    !signInMode || settings.data?.memberRole === "owner";

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (overLimit || save.isPending) return;
    setStatusText(null);
    save.mutate({ about });
  };

  return (
    <div className="cook-edge">
      <BorrowedPage
        kind="Settings"
        back={{ label: "Back to the kitchen", href: "/kitchen" }}
        ready={settings.data !== undefined}
      >
        <div className={`min-h-0 flex-1 overflow-y-auto pb-[calc(48*var(--cpx))] ${EDGE_X}`}>
          <div className="max-w-[calc(720*var(--cpx))] pt-[var(--space-4)]">
            {settings.error ? (
              <p role="status" className={LABEL}>
                Could not load settings just now.
              </p>
            ) : !settings.data ? (
              <p role="status" className={LABEL}>
                Loading settings…
              </p>
            ) : (
              <>
                <form id="about" onSubmit={onSubmit} className="flex flex-col gap-[var(--space-4)]">
                  <div>
                    <label
                      htmlFor={fieldId}
                      className="block font-[family-name:var(--font-display)] text-[length:var(--type-chip)] leading-tight font-normal text-ink [font-synthesis:none]"
                    >
                      About my kitchen
                    </label>
                    <p className={`mt-[var(--space-2)] ${LABEL} leading-[1.35]`}>
                      Who eats here, allergies, or what you avoid. Ask Sous keeps this in mind.
                    </p>
                  </div>

                  <textarea
                    id={fieldId}
                    data-holds-keys
                    rows={6}
                    maxLength={ABOUT_LIMIT}
                    value={about}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      setStatusText(null);
                    }}
                    placeholder="For example: Four of us, one vegetarian. Nobody eats peanuts."
                    className={`w-full rounded-[var(--radius-2)] border border-ink/[.2] bg-transparent p-[var(--space-4)] font-[family-name:var(--font-text)] text-[length:var(--type-meta)] leading-[1.45] font-medium text-ink placeholder:text-ink-soft ${FOCUS}`}
                  />

                  <div className="flex flex-wrap items-center justify-between gap-[var(--space-4)]">
                    <span className={LABEL}>
                      {charCount} / {ABOUT_LIMIT}
                    </span>

                    <button
                      type="submit"
                      disabled={save.isPending || overLimit}
                      aria-disabled={save.isPending || overLimit}
                      className={`${FOOT_FILL} px-[calc(32*var(--cpx))] ${
                        save.isPending || overLimit
                          ? FOOT_FILL_WAITS
                          : "bg-ember text-paper"
                      }`}
                    >
                      {save.isPending ? "Saving…" : "Save"}
                    </button>
                  </div>

                  {statusText && (
                    <p
                      role="status"
                      className={`text-[length:var(--type-meta)] font-medium ${
                        isError ? "text-ink" : "text-ink-soft"
                      }`}
                    >
                      {statusText}
                    </p>
                  )}
                </form>

                {signInMode && circleOverview.data?.inCircle && (
                  <CircleSection
                    circleName={circleOverview.data.circleName}
                    members={circleOverview.data.members}
                    isOwner={settings.data?.memberRole === "owner"}
                  />
                )}
                {canManageCollections && <CollectionsSection />}
                {canManageCollections && <LinkedGoogleDocSection />}
                {canManageTokens && <SendingTokensSection />}
                <section
                  data-settings-feedback
                  aria-labelledby="settings-feedback-heading"
                  className="mt-[var(--space-7)] border-t border-ink/[.11] pt-[var(--space-6)]"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-[var(--space-3)]">
                    <h2
                      id="settings-feedback-heading"
                      className="font-[family-name:var(--font-display)] text-[length:var(--type-chip)] leading-tight font-normal text-ink [font-synthesis:none]"
                    >
                      Feedback
                    </h2>
                    <FeedbackTrigger screen="settings" label="Send feedback" />
                  </div>
                  <p className={`mt-[var(--space-2)] ${LABEL} leading-[1.35]`}>
                    Let us know if something felt off or didn&apos;t work as expected.
                  </p>
                </section>
              </>
            )}
          </div>
        </div>
      </BorrowedPage>
    </div>
  );
}

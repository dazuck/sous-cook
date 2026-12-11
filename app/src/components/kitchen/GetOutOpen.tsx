"use client";

/**
 * Get out opened over the steps: "Tap 'Get out' and the list takes the whole
 * area under the title: its groups side by side as columns, same size words,
 * amounts shown, so most recipes fit with no scrolling. Tap Close, Escape, or
 * Start, and the steps come back."
 *
 * - `useGetOutOpen`: whether the list is open. Not stored: it opens closed each time the opening is shown,
 *   and the focus goes back to the "Get out" button when the cook closes it.
 * - `GetOutToggle`: the "Get out" heading as its button, with the Ahead note's chevron pointing down.
 * - `GetOutOpen`: the open list over the opening's body, its groups in columns (`openLayout`), the Ahead
 *   note in full above them, the serving stepper and Close at its head.
 *
 * The resting column stays as it was (`Timetable.tsx`); this file holds the open view so the steps' own
 * drawing is left alone.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type { GetOutModel } from "@/lib/kitchen/get-out";
import type { Measure } from "@/lib/kitchen/sheet-layout";
import { footMask, useMoreBelow } from "@/hooks/useMoreBelow";
import { MeasurementPopover } from "./MeasurementPopover";
import { ServingStepper, type ServingStepperProps } from "./ServingStepper";
import {
  nameAfterAmount,
  openGroups,
  openLayout,
  openLine,
  OPEN_COLUMN_GAP,
  OPEN_CONTINUED,
  OPEN_HEAD_GAP,
  openGroupGap,
  type OpenLayout,
} from "./get-out-open";

/** The one curve (DS §3). */
const EASE = "cubic-bezier(0.32,0.72,0,1)";
/** A borrowed surface's cross-fade (DS §5, Whole recipe's 200 ms). */
const FADE_MS = 200;
const FOCUS = "outline-none focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ink";
const FOCUS_IN = "outline-none focus-visible:outline-3 focus-visible:-outline-offset-4 focus-visible:outline-ink";
/** The room the serving stepper's − and + keep above and below their words: their 80 cpx touch stands 24 cpx past them (`ServingStepper`'s -my). */
const STEP_REACH = 24;
/** The gap from the head to the Ahead note under it, and to the columns. */
const AHEAD_GAP = 8;
const COLUMNS_GAP = 14;
const NO_SCROLLBAR = "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
/** The dotted rule's colour and offset under an amount that opens (the step pairs' own). */
const AMOUNT_RULE_INK = "decoration-ink-soft underline-offset-[0.15em]";

const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The Ahead note's chevron (`Timetable`'s), pointing down to open and up to close. */
function Chevron({ size, turn }: { size: number; turn: "down" | "up" }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ width: size, height: size, transform: turn === "down" ? "rotate(-90deg)" : "rotate(90deg)" }}
    >
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

/**
 * Whether Get out is open. It opens closed each time the opening is shown (and closes with Start, which
 * leaves the opening); closed by the cook, the focus goes back to the "Get out" button.
 */
export function useGetOutOpen(opening: boolean) {
  const [open, setOpen] = useState(false);
  const [shownFor, setShownFor] = useState(opening);
  if (shownFor !== opening) {
    setShownFor(opening);
    setOpen(false);
  }
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const back = useRef(false);
  const openList = useCallback(() => setOpen(true), []);
  const close = useCallback(() => {
    back.current = true;
    setOpen(false);
  }, []);
  useLayoutEffect(() => {
    if (open || !back.current) return;
    back.current = false;
    toggleRef.current?.focus({ preventScroll: true });
  }, [open]);
  return { open, openList, close, toggleRef };
}

/** The "Get out" heading's words as its button: the open mark after them, a 48 px target. */
export function GetOutToggle({
  label,
  open,
  onOpen,
  c,
  buttonRef,
}: {
  label: string;
  open: boolean;
  onOpen: () => void;
  c: number;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      data-get-out-toggle
      aria-expanded={open}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      // The words keep their line (28 cpx); the target is the 48 px band through them, the ring drawn inside
      // it, since the button stands flush with the column's clip.
      className="pointer-events-auto relative inline-flex cursor-pointer items-center gap-[calc(4*var(--cpx))] text-left font-semibold text-ink outline-none after:absolute after:inset-x-0 after:top-1/2 after:h-[48px] after:-translate-y-1/2 after:rounded-[var(--radius-1)] focus-visible:after:outline-3 focus-visible:after:-outline-offset-4 focus-visible:after:outline-ink"
    >
      {label}
      <span aria-hidden="true" className="inline-flex shrink-0 text-ink">
        <Chevron size={22 * c} turn="down" />
      </span>
    </button>
  );
}

/** Counting the fonts arriving: the columns are laid on the canvas's measure, which changes as they do. */
function useFontsLoaded(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (typeof document === "undefined" || !document.fonts) return;
    const again = () => setN((k) => k + 1);
    document.fonts.addEventListener("loadingdone", again);
    return () => document.fonts.removeEventListener("loadingdone", again);
  }, []);
  return n;
}

export interface GetOutOpenProps {
  open: boolean;
  onClose: () => void;
  /** One counter px, in CSS px. */
  c: number;
  /** The opening's body, in CSS px: the open list stands over it. */
  box: { left: number; top: number; width: number; height: number };
  label: string;
  model: GetOutModel;
  stepper: Omit<ServingStepperProps, "className"> | null;
  scaleNote: string | null;
  /** The Ahead note in full ("Missed it?" working), or null where the meal has none. */
  ahead: ReactNode;
  /** Text widths for the columns; the page's canvas. */
  measure: () => Measure;
}

/**
 * The open list. Fades in over the body (200 ms; none under reduced motion) and out the same way, taking
 * no taps while it goes. Escape closes it unless something over it holds the keys (a conversions panel,
 * Ask, the More menu), each of which takes its Escape first.
 */
export function GetOutOpen(props: GetOutOpenProps) {
  const { open, onClose } = props;
  // Drawn while open, and through the fade out after.
  const [leaving, setLeaving] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    setLeaving(!open && !reduced());
  }
  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(() => setLeaving(false), FADE_MS);
    return () => window.clearTimeout(t);
  }, [leaving]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector("[data-holds-keys], [data-ask='open']")) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open && !leaving) return null;
  return <OpenList {...props} />;
}

function OpenList({ open, onClose, c, box, label, model, stepper, scaleNote, ahead, measure }: GetOutOpenProps) {
  const px = (v: number) => v * c;
  const rootRef = useRef<HTMLElement | null>(null);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const listId = useId();

  // In: the focus to Close, and the fade. Out: the fade, then `GetOutOpen` lets it go.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (open) closeRef.current?.focus({ preventScroll: true });
    if (reduced()) return;
    const a = el.animate(open ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0 }], {
      duration: FADE_MS,
      easing: EASE,
      fill: "forwards",
    });
    return () => a.cancel();
  }, [open]);

  // The columns' room: the area's width, and the height from its top to the open list's foot. Measured on
  // the page (the head and the note above it wrap as they will); the columns themselves are worked out from
  // the words (`openLayout`), never from what is drawn.
  const [room, setRoom] = useState<{ w: number; h: number } | null>(null);
  const hasAhead = Boolean(ahead);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const area = areaRef.current;
    if (!root || !area) return;
    const read = () => {
      const pad = parseFloat(getComputedStyle(root).paddingBottom) || 0;
      const w = area.clientWidth / c;
      const h = (root.clientHeight - area.offsetTop - pad) / c;
      setRoom((r) => (r && Math.abs(r.w - w) < 0.5 && Math.abs(r.h - h) < 0.5 ? r : { w, h }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(root);
    for (const child of root.children) if (child !== area) ro.observe(child);
    return () => ro.disconnect();
    // Again where the Ahead note comes or goes: the observer watches the children there were.
  }, [c, hasAhead]);

  const fonts = useFontsLoaded();
  const groups = useMemo(() => openGroups(model), [model]);
  const layout = useMemo((): OpenLayout | null => {
    if (!room) return null;
    return openLayout(groups, { width: room.w, height: room.h }, measure());
    // `fonts` counts the faces arriving: the same words measure anew.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, room, measure, fonts]);

  const mask = footMask(useMoreBelow(rootRef, `${layout?.height ?? 0}|${layout?.size ?? 0}|${room?.h ?? 0}`));

  const size = layout?.size ?? 22;
  const line = openLine(size);
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const stepsHere = stepper !== null && stepper.scales !== false;
  const ingredientsOf = (key: string) => (key === "fridge" ? model.fridge : key === "pantry" ? model.pantry : null);

  return (
    <section
      ref={rootRef}
      id={listId}
      data-get-out-open
      data-get-out-open-size={layout?.size}
      data-get-out-open-fits={layout ? String(layout.fits) : undefined}
      aria-label={label}
      // Going, it takes no taps, no keys and is read by nothing: the steps under it are the page again.
      inert={!open || undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      // Over the body, on its ground; the whole of it scrolls as one where the columns run past its foot.
      className={`absolute z-[8] flex flex-col overflow-x-hidden overflow-y-auto overscroll-contain bg-ground [touch-action:pan-y] ${NO_SCROLLBAR} ${
        open ? "pointer-events-auto" : "pointer-events-none"
      }`}
      style={{
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        paddingBottom: px(8),
        maskImage: mask,
        WebkitMaskImage: mask,
      }}
    >
      {/* The head: "Get out", the serving stepper, and Close at the right. With − and + it keeps the room
          their touch reaches past their words (24 cpx), as the resting column does: over itself, so the
          touch and rings stand inside the area's clip, and under itself, the gap below counted, so the touch
          stops where the Ahead note or the columns start. Beside "Get out" or wrapped under it, the
          stepper's foot is the head's. Else 12 cpx over it. */}
      <div
        data-get-out-open-head
        className="flex shrink-0 items-start justify-between gap-x-[calc(18*var(--cpx))]"
        style={{
          minHeight: 48,
          paddingTop: px(stepsHere ? STEP_REACH : 12),
          paddingBottom: stepsHere ? px(STEP_REACH - (hasAhead ? AHEAD_GAP : COLUMNS_GAP)) : undefined,
        }}
      >
        <div className="flex min-h-[48px] min-w-0 flex-wrap items-center gap-x-[calc(26*var(--cpx))] gap-y-[calc(4*var(--cpx))]">
          <h2 className="m-0 font-semibold whitespace-nowrap text-ink" style={{ fontSize: px(24), lineHeight: `${px(28)}px` }}>
            {label}
            {scaleNote && !stepper && (
              <>
                {" "}
                <span data-scale-note className="font-medium text-ink-soft" style={{ fontSize: px(22) }}>
                  {scaleNote}
                </span>
              </>
            )}
          </h2>
          {stepper && <ServingStepper {...stepper} />}
        </div>
        <button
          ref={closeRef}
          type="button"
          data-get-out-close
          aria-expanded={true}
          aria-controls={listId}
          aria-label={`Close ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className={`relative inline-flex min-h-[48px] min-w-[48px] shrink-0 cursor-pointer items-center justify-center gap-[calc(4*var(--cpx))] rounded-[var(--radius-1)] px-[calc(6*var(--cpx))] font-semibold whitespace-nowrap text-ink active:bg-sand ${FOCUS_IN}`}
          style={{ fontSize: px(22), lineHeight: `${px(26)}px` }}
        >
          Close
          <Chevron size={px(22)} turn="up" />
        </button>
      </div>

      {ahead && (
        <div data-get-out-open-ahead className="shrink-0" style={{ marginTop: px(AHEAD_GAP) }}>
          {ahead}
        </div>
      )}

      {/* The groups in columns, side by side. */}
      <div
        ref={areaRef}
        data-get-out-columns
        data-columns={layout?.columns}
        className="flex shrink-0 items-start"
        style={{ marginTop: px(COLUMNS_GAP), gap: px(OPEN_COLUMN_GAP) }}
      >
        {layout?.pieces.map((col, ci) => (
          <div key={ci} data-get-out-column className="flex shrink-0 flex-col" style={{ width: px(layout.columnWidth), gap: px(openGroupGap(size)) }}>
            {col.map((piece) => {
              const g = byKey.get(piece.key)!;
              const ingredients = ingredientsOf(piece.key);
              return (
                <div key={`${piece.key}:${piece.from}`} data-get-out-open-group={piece.key} data-continued={piece.head ? undefined : ""}>
                  {/* Every piece under its group's heading: where the group runs on from the column before,
                      "(continued)" after it in the quiet weight, so no column starts with items unnamed. */}
                  <h3
                    data-get-out-open-subhead={piece.key}
                    className="m-0 font-semibold text-ink-soft"
                    style={{ fontSize: px(size), lineHeight: `${px(line)}px`, marginBottom: px(OPEN_HEAD_GAP) }}
                  >
                    {g.head}
                    {!piece.head && <span className="font-medium">{OPEN_CONTINUED}</span>}
                  </h3>
                  <ul className="m-0 list-none p-0">
                    {ingredients
                      ? ingredients.slice(piece.from, piece.to).map((it) => (
                          <li
                            key={it.index}
                            data-get-out-open-item
                            data-ingredient-index={it.index}
                            className="block"
                            style={{ fontSize: px(size), lineHeight: `${px(line)}px` }}
                          >
                            {it.amount ? (
                              it.opens ? (
                                // An amount with conversions opens them, as at rest (DS §6, v1.53), the panel
                                // drawn in the opening's layer.
                                <MeasurementPopover
                                  stated={it.opens.stated}
                                  conversions={it.opens.conversions}
                                  servesBase={it.opens.servesBase}
                                  exact={it.opens.exact}
                                  className={FOCUS}
                                >
                                  <span data-amount data-amount-words className={`font-bold text-ink ${AMOUNT_RULE_INK}`}>
                                    {it.amount}
                                  </span>{" "}
                                  <span data-ingredient-name className="font-medium text-ink">
                                    {nameAfterAmount(it.bare)}
                                  </span>
                                </MeasurementPopover>
                              ) : (
                                <>
                                  <span data-amount className="font-bold text-ink">
                                    {it.amount}
                                  </span>{" "}
                                  <span data-ingredient-name className="font-medium text-ink">
                                    {nameAfterAmount(it.bare)}
                                  </span>
                                </>
                              )
                            ) : (
                              <span data-ingredient-name className="font-medium text-ink">
                                {it.bare}
                              </span>
                            )}
                          </li>
                        ))
                      : model.equipment.slice(piece.from, piece.to).map((eq) => (
                          <li
                            key={eq}
                            data-get-out-open-item
                            className="block font-medium text-ink"
                            style={{ fontSize: px(size), lineHeight: `${px(line)}px` }}
                          >
                            {eq}
                          </li>
                        ))}
                  </ul>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}

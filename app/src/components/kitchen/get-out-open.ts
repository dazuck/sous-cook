/**
 * Get out opened over the steps: the list takes the opening's whole body, its
 * groups set side by side as columns. This is the rule for how the groups go
 * into columns, worked out by arithmetic from the area and the page's text
 * measure, so it is the same sum in the browser and in a unit test.
 *
 * - One column a group, as wide as the area allows; more, narrower ones only where a group runs past the
 *   area's foot, up to as many as fit its width at least `minColumn(size)` wide each.
 * - Each group in a column of its own where they fit so. Else groups go in order, top to bottom, then on to
 *   the next column. A group goes whole into a column: where it would run past the column's foot it starts
 *   the next one. Only a group taller than the whole area is split, and then it runs on at the top of the
 *   next column under its heading again, "(continued)" after it, so no column starts with items unnamed.
 * - The words are set one step up from the list's resting size (the Counter scale's 30 cpx quantity chip
 *   over its 22 cpx meta) where the whole list fits at that size with no column past the area's foot; else
 *   at the resting 22. Where it does not fit even then, the columns are made as tall as it takes to hold it,
 *   and the open area scrolls as one.
 *
 * Everything is in counter px (cpx), the unit the opening is drawn in (`--cpx`).
 */

import type { GetOutItem, GetOutModel } from "@/lib/kitchen/get-out";
import type { Measure } from "@/lib/kitchen/sheet-layout";

/** The sizes tried, in order: the Counter scale's quantity chip, then the list's resting meta (DS §2). */
export const OPEN_SIZES = [30, 22] as const;
export type OpenSize = (typeof OPEN_SIZES)[number];

/** The gap between columns. */
export const OPEN_COLUMN_GAP = 32;

/** One line of the list at `size`: the resting list's 26 cpx line at 22, 36 at 30. */
export function openLine(size: number): number {
  return size === 22 ? 26 : Math.round(size * 1.2);
}

/** The gap under a group's heading, and between one group's foot and the next one's heading. */
export const OPEN_HEAD_GAP = 2;
export function openGroupGap(size: number): number {
  return Math.round(openLine(size) / 2);
}

/** A column's narrowest: nine of the size's ems (198 cpx at 22, 270 at 30). */
export function minColumn(size: number): number {
  return 9 * size;
}

/** How many columns fit `width` cpx at `size`: as many as are each at least `minColumn` wide, one at least. */
export function columnsFit(width: number, size: number): number {
  return Math.max(1, Math.floor((width + OPEN_COLUMN_GAP) / (minColumn(size) + OPEN_COLUMN_GAP)));
}

/** One run of an item's words, as drawn: an amount in 700, a name in 500. */
export interface OpenRun {
  text: string;
  weight: number;
}

/** A group of the list (Equipment, Fridge & counter, Pantry & spices): its heading and its items as drawn. */
export interface OpenGroup {
  key: string;
  head: string;
  items: readonly (readonly OpenRun[])[];
}

/**
 * A piece of one group in one column: its items `from` (inclusive) to `to` (exclusive). Every piece is led
 * by its group's heading; `head` false where the group runs on from the column before ("(continued)").
 */
export interface OpenPiece {
  key: string;
  head: boolean;
  from: number;
  to: number;
}

export interface OpenLayout {
  size: OpenSize;
  /** The columns drawn: one a group to start with, more where a group runs over, at most `columnsFit`. */
  columns: number;
  /** Each column's width, cpx. */
  columnWidth: number;
  /** What each column holds, top to bottom. */
  pieces: OpenPiece[][];
  /** The tallest column, cpx. */
  height: number;
  /** The whole list stands in the area; false where the columns run past it and the area scrolls. */
  fits: boolean;
}

/** The lines an item's words take in `width` cpx: greedy, breaking only at spaces, as the browser sets them. */
export function itemLines(runs: readonly OpenRun[], width: number, size: number, measure: Measure): number {
  const space = measure(" ", size, 500);
  const words: number[] = [];
  let word: number | null = null;
  for (const r of runs) {
    for (const piece of r.text.split(/( +)/)) {
      if (piece === "") continue;
      if (piece.trim() === "") {
        if (word !== null) words.push(word);
        word = null;
      } else word = (word ?? 0) + measure(piece, size, r.weight);
    }
  }
  if (word !== null) words.push(word);
  let lines = words.length > 0 ? 1 : 0;
  let x = 0;
  for (const w of words) {
    if (x === 0) x = w;
    else if (x + space + w <= width + 0.01) x += space + w;
    else {
      lines += 1;
      x = w;
    }
  }
  return lines;
}

/** What a run-on piece's heading adds after the group's name, in the quiet weight. */
export const OPEN_CONTINUED = " (continued)";

/** A group's heading as drawn: its name in 600, and "(continued)" in 500 where the group runs on. */
export function openHeadRuns(head: string, continued: boolean): OpenRun[] {
  return continued ? [{ text: head, weight: 600 }, { text: OPEN_CONTINUED, weight: 500 }] : [{ text: head, weight: 600 }];
}

/**
 * The groups packed into at most `columns` columns `height` cpx tall, or null where they do not go. A
 * group's heading is never left alone at a column's foot: a piece always holds an item. `own`: each group
 * starts a column of its own; else a group goes on under the one before it where it fits there.
 */
export function packColumns(
  groups: readonly OpenGroup[],
  r: { columns: number; columnWidth: number; height: number; size: number; own?: boolean },
  measure: Measure,
): { pieces: OpenPiece[][]; height: number } | null {
  const line = openLine(r.size);
  // A heading wraps in a narrow column as an item does.
  const headOf = (head: string, continued: boolean) => itemLines(openHeadRuns(head, continued), r.columnWidth, r.size, measure) * line + OPEN_HEAD_GAP;
  const gap = openGroupGap(r.size);
  const cols: OpenPiece[][] = [[]];
  let y = 0;
  let tallest = 0;
  const next = () => {
    tallest = Math.max(tallest, y);
    cols.push([]);
    y = 0;
  };
  for (const g of groups) {
    if (g.items.length === 0) continue;
    const heights = g.items.map((it) => itemLines(it, r.columnWidth, r.size, measure) * line);
    const headH = headOf(g.head, false);
    const whole = headH + heights.reduce((a, b) => a + b, 0);
    const lead = y > 0 ? gap : 0;
    if (r.own && y > 0) next();
    else if (y > 0 && y + lead + whole > r.height + 0.01) {
      // It does not go under what this column holds. A group the area can hold whole starts the next
      // column; a taller one starts here if its heading and first item fit, else there too.
      if (whole <= r.height + 0.01 || y + lead + headH + heights[0]! > r.height + 0.01) next();
    }
    y += y > 0 ? gap : 0;
    y += headH;
    let piece: OpenPiece = { key: g.key, head: true, from: 0, to: 0 };
    heights.forEach((h, i) => {
      if (i > piece.from && y + h > r.height + 0.01) {
        piece.to = i;
        cols[cols.length - 1]!.push(piece);
        next();
        piece = { key: g.key, head: false, from: i, to: i };
        y = headOf(g.head, true);
      }
      y += h;
    });
    piece.to = g.items.length;
    cols[cols.length - 1]!.push(piece);
  }
  tallest = Math.max(tallest, y);
  const used = cols.filter((c) => c.length > 0);
  if (used.length > r.columns) return null;
  return { pieces: used, height: tallest };
}

/** The groups' headings, as the resting list names them. */
export const OPEN_HEADS = { equipment: "Equipment", fridge: "Fridge & counter", pantry: "Pantry & spices" } as const;

/** An ingredient's name after its amount, e.g. "14 oz noodles", as the resting list says it with amounts shown. */
export function nameAfterAmount(bare: string): string {
  return bare.charAt(0).toLowerCase() + bare.slice(1);
}

/** The list's groups as the open view draws them: amounts always shown (in 700), each name in 500. */
export function openGroups(model: GetOutModel): OpenGroup[] {
  const ingredient = (it: GetOutItem): OpenRun[] =>
    it.amount ? [{ text: it.amount, weight: 700 }, { text: ` ${nameAfterAmount(it.bare)}`, weight: 500 }] : [{ text: it.bare, weight: 500 }];
  return [
    { key: "equipment", head: OPEN_HEADS.equipment, items: model.equipment.map((eq) => [{ text: eq, weight: 500 }]) },
    { key: "fridge", head: OPEN_HEADS.fridge, items: model.fridge.map(ingredient) },
    { key: "pantry", head: OPEN_HEADS.pantry, items: model.pantry.map(ingredient) },
  ].filter((g) => g.items.length > 0);
}

/**
 * How the open list is set in an area `width` × `height` cpx: the larger size where the whole list fits
 * there, every column within the area's foot, else the resting size, its columns made as tall as it takes
 * (`fits` false: the area scrolls). A packing whose tallest column runs past the foot (a heading and first
 * item taller than the area, which no column break can help) is never called fitting.
 */
export function openLayout(groups: readonly OpenGroup[], area: { width: number; height: number }, measure: Measure): OpenLayout {
  const shape = (size: OpenSize, columns: number) => ({ size, columns, columnWidth: (area.width - (columns - 1) * OPEN_COLUMN_GAP) / columns });
  for (const size of OPEN_SIZES) {
    // Each group in a column of its own, as wide as that leaves (fewer words wrap), where they fit so;
    // else groups go on under each other, in more, narrower columns only as it takes, up to as many as fit.
    const most = columnsFit(area.width, size);
    const first = Math.max(1, Math.min(groups.length, most));
    const tries = [{ n: first, own: true }, ...Array.from({ length: most - first + 1 }, (_, k) => ({ n: first + k, own: false }))];
    for (const { n, own } of tries) {
      const s = shape(size, n);
      const packed = packColumns(groups, { ...s, height: area.height, own }, measure);
      if (packed && packed.height <= area.height + 0.01) return { ...s, ...packed, fits: true };
    }
  }
  // Even at the resting size it runs past the area: as many columns as fit, grown a line at a time until
  // it goes. One column as tall as the whole list always does, so this ends.
  const s = shape(22, columnsFit(area.width, 22));
  const line = openLine(22);
  for (let h = Math.max(line, area.height) + line; ; h += line) {
    const packed = packColumns(groups, { ...s, height: h }, measure);
    if (packed) return { ...s, ...packed, fits: false };
  }
}

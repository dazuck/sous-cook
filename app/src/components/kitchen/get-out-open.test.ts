import { describe, expect, it } from "vitest";
import { advanceMeasure as measure } from "@/lib/kitchen/__tests__/advance-measure";
import { loadCookPlanFixtures } from "@/lib/kitchen/__tests__/load-cook-plan-fixtures";
import { buildGetOut } from "@/lib/kitchen/get-out";
import {
  columnsFit,
  itemLines,
  minColumn,
  openGroupGap,
  openGroups,
  openHeadRuns,
  openLayout,
  openLine,
  packColumns,
  OPEN_COLUMN_GAP,
  OPEN_HEAD_GAP,
  type OpenGroup,
  type OpenLayout,
} from "./get-out-open";

/**
 * Every stored meal in the cook-plan corpus (the e2e suite seeds its queue from it).
 */
const MEALS = loadCookPlanFixtures().map((f) => ({
  name: f.name,
  groups: openGroups(buildGetOut({ ingredients: f.recipe.ingredients, steps: f.recipe.steps })),
}));

/**
 * The open area on the tablet, in cpx: the opening's body is 890 cpx wide on its side (1280×800) and 530
 * upright (800×1280). The columns get what the head leaves: 328 cpx on its side with no Ahead note (223
 * under the cookies' three-line note), 518 upright at the shortest.
 */
const WIDE = { width: 890, height: 328 };
const WIDE_UNDER_NOTE = { width: 890, height: 223 };
const UPRIGHT = { width: 530, height: 518 };

/** Each group's items, in order, as the columns hold them. */
function itemsOf(layout: OpenLayout): Map<string, number[]> {
  const seen = new Map<string, number[]>();
  for (const col of layout.pieces)
    for (const p of col) {
      const at = seen.get(p.key) ?? [];
      for (let i = p.from; i < p.to; i++) at.push(i);
      seen.set(p.key, at);
    }
  return seen;
}

/** A heading's height in a column `width` cpx wide at `size`: its lines (it wraps as an item does) and the gap under it. */
function headHeight(head: string, continued: boolean, width: number, size: number): number {
  return itemLines(openHeadRuns(head, continued), width, size, measure) * openLine(size) + OPEN_HEAD_GAP;
}

/** A group's height in a column `width` cpx wide at `size`: its heading and its items' lines. */
function groupHeight(g: OpenGroup, width: number, size: number): number {
  const line = openLine(size);
  return headHeight(g.head, false, width, size) + g.items.reduce((a, it) => a + itemLines(it, width, size, measure) * line, 0);
}

/**
 * A column's height as it is drawn: its pieces, each under its heading ("(continued)" after it where the
 * group runs on), their lines, and the gap between pieces.
 */
function columnHeight(layout: OpenLayout, col: OpenLayout["pieces"][number], groups: readonly OpenGroup[]): number {
  const line = openLine(layout.size);
  return col.reduce((y, p, i) => {
    const g = groups.find((x) => x.key === p.key)!;
    const items = g.items.slice(p.from, p.to).reduce((a, it) => a + itemLines(it, layout.columnWidth, layout.size, measure) * line, 0);
    return y + (i > 0 ? openGroupGap(layout.size) : 0) + headHeight(g.head, !p.head, layout.columnWidth, layout.size) + items;
  }, 0);
}

describe("Get out opened over the steps: how many columns fit", () => {
  it("as many as are each at least nine ems wide, the gaps between them counted; one at least", () => {
    expect(minColumn(22)).toBe(198);
    expect(minColumn(30)).toBe(270);
    // On its side the body holds three columns at 30 and four at 22; upright, two at 22 and one at 30.
    expect(columnsFit(WIDE.width, 30)).toBe(3);
    expect(columnsFit(WIDE.width, 22)).toBe(4);
    expect(columnsFit(UPRIGHT.width, 22)).toBe(2);
    expect(columnsFit(UPRIGHT.width, 30)).toBe(1);
    // Exactly at the edge: two 198 cpx columns and their gap.
    expect(columnsFit(2 * 198 + OPEN_COLUMN_GAP, 22)).toBe(2);
    expect(columnsFit(2 * 198 + OPEN_COLUMN_GAP - 1, 22)).toBe(1);
    expect(columnsFit(40, 22)).toBe(1);
  });
});

describe("Get out opened over the steps: the groups in columns, over every stored meal", () => {
  for (const area of [WIDE, WIDE_UNDER_NOTE, UPRIGHT]) {
    const form = area === WIDE ? "on its side" : area === UPRIGHT ? "upright" : "on its side under a long Ahead note";
    it(`${form}: every item once and in order, no column past the area, no more columns than fit`, () => {
      for (const m of MEALS) {
        const layout = openLayout(m.groups, area, measure);
        const seen = itemsOf(layout);
        for (const g of m.groups) expect(seen.get(g.key), `${m.name}: ${g.key}`).toEqual(g.items.map((_, i) => i));
        expect(layout.pieces.length, m.name).toBeLessThanOrEqual(layout.columns);
        expect(layout.columns, m.name).toBeLessThanOrEqual(columnsFit(area.width, layout.size));
        // One column a group to start with; more only where a group ran over.
        expect(layout.columns, m.name).toBeGreaterThanOrEqual(Math.min(m.groups.length, columnsFit(area.width, layout.size)));
        const limit = layout.fits ? area.height : layout.height;
        for (const col of layout.pieces) expect(columnHeight(layout, col, m.groups), m.name).toBeLessThanOrEqual(limit + 0.01);
        expect(layout.height, m.name).toBeCloseTo(Math.max(...layout.pieces.map((col) => columnHeight(layout, col, m.groups))), 6);
      }
    });

    it(`${form}: a group is split across columns only when it is taller than the area, and a heading always leads an item`, () => {
      for (const m of MEALS) {
        const layout = openLayout(m.groups, area, measure);
        const height = layout.fits ? area.height : layout.height;
        for (const g of m.groups) {
          const pieces = layout.pieces.flat().filter((p) => p.key === g.key);
          expect(pieces[0]!.head, `${m.name}: ${g.key} starts with its heading`).toBe(true);
          for (const p of pieces) expect(p.to, `${m.name}: ${g.key} piece holds an item`).toBeGreaterThan(p.from);
          if (groupHeight(g, layout.columnWidth, layout.size) <= height) expect(pieces.length, `${m.name}: ${g.key} is whole`).toBe(1);
        }
      }
    });
  }

  it("on its side every stored meal stands whole, with no scrolling, most at the larger size; upright too, and the cookies under their note", () => {
    for (const area of [WIDE, UPRIGHT]) {
      const sizes = MEALS.map((m) => ({ name: m.name, ...openLayout(m.groups, area, measure) }));
      for (const s of sizes) expect(s.fits, s.name).toBe(true);
      if (area === WIDE) expect(sizes.filter((s) => s.size === 30).length).toBeGreaterThan(sizes.length / 2);
    }
    const cookies = MEALS.find((m) => m.name === "chewy-oat-cookies")!;
    expect(openLayout(cookies.groups, WIDE_UNDER_NOTE, measure).fits).toBe(true);
  });

  it("each group whole in its own column where that fits: the chickpea stew's three groups side by side", () => {
    const stew = MEALS.find((m) => m.name === "overnight-chickpea-stew")!;
    const layout = openLayout(stew.groups, WIDE, measure);
    expect(layout.pieces.map((col) => col.map((p) => p.key))).toEqual(stew.groups.map((g) => [g.key]));
  });
});

describe("Get out opened over the steps: sizes and the last resort", () => {
  const item = (text: string) => [{ text, weight: 500 }];
  const group = (key: string, n: number): OpenGroup => ({ key, head: key, items: Array.from({ length: n }, (_, i) => item(`Thing ${i + 1}`)) });

  it("the larger size where the whole list fits at it, else the resting size", () => {
    // Three short groups: 30 cpx, three columns.
    const small = openLayout([group("a", 3), group("b", 3), group("c", 3)], WIDE, measure);
    expect(small).toMatchObject({ size: 30, columns: 3, fits: true });
    expect(small.pieces.map((col) => col.map((p) => p.key))).toEqual([["a"], ["b"], ["c"]]);
    // 26 things: at 30 cpx (36 cpx lines) three columns hold 3 × 9 rows less the headings; at 22 they fit.
    const more = openLayout([group("a", 10), group("b", 8), group("c", 8)], WIDE, measure);
    expect(more).toMatchObject({ size: 22, fits: true });
  });

  it("a short group goes on under the one before it; one that would run past the foot starts the next column", () => {
    const H = 300;
    const packed = packColumns([group("a", 4), group("b", 3), group("c", 8)], { columns: 3, columnWidth: 270, height: H, size: 22 }, measure)!;
    // a: 28 + 104 = 132; b under it: 13 + 28 + 78 = 251; c (28 + 208 = 236) runs past 300 there, so it starts column 2.
    expect(packed.pieces.map((col) => col.map((p) => p.key))).toEqual([["a", "b"], ["c"]]);
  });

  it("a group taller than the area runs on into the next column under its heading again, marked continued", () => {
    const r = { columns: 3, columnWidth: 270, height: 400, size: 22 };
    const groups = [group("a", 2), group("b", 20)];
    const packed = packColumns(groups, r, measure)!;
    const b = packed.pieces.flat().filter((p) => p.key === "b");
    expect(b.length).toBe(2);
    expect(b.map((p) => p.head)).toEqual([true, false]);
    expect(b[0]!.to).toBe(b[1]!.from);
    expect(b[1]!.to).toBe(20);
    // The run-on column counts its heading line: 28 + 26 × the items it holds, within the 400.
    const shape = { size: 22 as const, columns: 3, columnWidth: 270, pieces: packed.pieces, height: packed.height, fits: true };
    const second = packed.pieces.find((col) => col.some((p) => p.key === "b" && !p.head))!;
    expect(columnHeight(shape, second, groups)).toBe(28 + 26 * (20 - b[1]!.from));
    for (const col of packed.pieces) expect(columnHeight(shape, col, groups)).toBeLessThanOrEqual(400);
    expect(packed.height).toBe(Math.max(...packed.pieces.map((col) => columnHeight(shape, col, groups))));
  });

  it("a layout whose tallest column runs past the area is never called fitting, and the larger size only where it fits", () => {
    // One thing: at 30 its heading and line take 38 + 36 = 74 cpx, at 22, 28 + 26 = 54.
    const one = [group("a", 1)];
    // 60 cpx: only the resting size fits, so it is the one chosen.
    expect(openLayout(one, { width: 890, height: 60 }, measure)).toMatchObject({ size: 22, fits: true, height: 54 });
    // 40 cpx: neither does; the area scrolls at the resting size.
    const tight = openLayout(one, { width: 890, height: 40 }, measure);
    expect(tight).toMatchObject({ size: 22, fits: false });
    expect(tight.height).toBeGreaterThan(40);
    // 74 cpx: the larger size, exactly.
    expect(openLayout(one, { width: 890, height: 74 }, measure)).toMatchObject({ size: 30, fits: true, height: 74 });
  });

  it("over every stored meal in a short area, a layout called fitting stands within it", () => {
    for (const height of [60, 90, 120, 160]) {
      for (const m of MEALS) {
        const area = { width: 890, height };
        const layout = openLayout(m.groups, area, measure);
        if (layout.fits) expect(layout.height, `${m.name} at ${height}`).toBeLessThanOrEqual(height + 0.01);
        else expect(openLayout(m.groups, area, measure).size, m.name).toBe(22);
      }
    }
  });

  it("where even the resting size runs past the area, the columns grow until it goes and the area scrolls", () => {
    const big = openLayout([group("a", 30), group("b", 30), group("c", 30)], WIDE, measure);
    expect(big.fits).toBe(false);
    expect(big.size).toBe(22);
    expect(big.height).toBeGreaterThan(WIDE.height);
    const seen = itemsOf(big);
    expect(seen.get("a")!.length + seen.get("b")!.length + seen.get("c")!.length).toBe(90);
  });

  it("a long item wraps inside its column and takes the lines it needs", () => {
    const words = [{ text: "½ cup", weight: 700 }, { text: " finely chopped flat-leaf parsley leaves and tender stems", weight: 500 }];
    expect(itemLines(words, 900, 22, measure)).toBe(1);
    expect(itemLines(words, 198, 22, measure)).toBeGreaterThan(1);
  });

  it("an empty list lays out as nothing", () => {
    expect(openLayout([], WIDE, measure)).toMatchObject({ pieces: [], height: 0, fits: true });
  });
});

/**
 * The shift right (one dish, DS v1.68): a one-dish recipe's separate ingredient
 * steps right in the list until the row that takes it in, and the one line jogs
 * with it. The rule on small plans written here, then the list over every stored
 * meal.
 */

import { describe, expect, it } from "vitest";
import { COOK_PLAN_VERSION, type CookPlan, type CookTask } from "./cook-plan";
import { strip } from "./cook-strip";
import { initialCookState, next } from "./cook-view";
import { SHIFT_STEP, isEquipment, listLanes, mealLines, shapeOf, type MealLines } from "./meal-lines";
import { layoutMealLines, type ListDrawing, type ListRow } from "./meal-lines-layout";
import { advanceMeasure as measure } from "./__tests__/advance-measure";
import { timetableCorpus } from "./__tests__/timetable-corpus";

// ---------------------------------------------------------------------------
// Small plans
// ---------------------------------------------------------------------------

let step = 0;
function t(id: string, needs: string[] = [], opts: { label?: string; kind?: CookTask["kind"]; est?: number; off?: boolean } = {}): CookTask {
  return {
    id,
    kind: opts.kind ?? "cook",
    text: opts.label ?? id,
    label: opts.label ?? id,
    ingredientIdx: [],
    sourceStep: step++,
    implied: false,
    needs,
    branch: "Main",
    minutes: { est: opts.est ?? 4, handsOff: opts.off ?? false },
  };
}
const planOf = (...tasks: CookTask[]): CookPlan => ({ version: COOK_PLAN_VERSION, tasks });

/** Each cook task's lane at the opening, in a prep mode (0: on the main line). */
function lanesOf(plan: CookPlan, mode: "first" | "go" = "first"): Record<string, number> {
  const L = mealLines(plan, strip(plan, initialCookState(mode)), { opening: true });
  expect(L.oneDish).toBe(true);
  const out: Record<string, number> = {};
  for (const q of L.stops) for (const id of q.mark.split("+")) out[id] = q.lane ?? 0;
  return out;
}
const shifted = (lanes: Record<string, number>) => Object.fromEntries(Object.entries(lanes).filter(([, l]) => l > 0));

describe("the rule, on plans written here", () => {
  it("a straight chain: nothing shifts", () => {
    const p = planOf(t("chop", [], { kind: "mise" }), t("sear", ["chop"]), t("simmer", ["sear"], { off: true, est: 20 }), t("serve", ["simmer"]));
    expect(shapeOf(p).straight).toBe(true);
    expect(listLanes(p, strip(p, initialCookState("first"))).size).toBe(0);
    expect(shifted(lanesOf(p))).toEqual({});
  });

  it("one strand: the noodles' rows step right until the row that takes them in; the dish and the prep stay left", () => {
    const p = planOf(
      t("chop", [], { kind: "mise" }),
      t("boil water", [], { label: "boil water", off: true, est: 8 }),
      t("cook noodles", ["boil water"], { label: "cook noodles" }),
      t("drain noodles", ["cook noodles"], { label: "drain noodles" }),
      t("heat wok", ["chop"], { label: "heat wok" }),
      t("add meat", ["heat wok"], { label: "add meat" }),
      t("cook meat", ["add meat"], { label: "cook meat" }),
      t("fry", ["cook meat"]),
      t("toss", ["fry", "drain noodles"]),
      t("serve", ["toss"]),
    );
    const sh = shapeOf(p);
    expect(sh.main).toEqual(["heat wok", "add meat", "cook meat", "fry", "toss", "serve"]);
    expect(sh.strands.map((x) => [x.tasks, x.join])).toEqual([[["boil water", "cook noodles", "drain noodles"], "toss"]]);
    for (const mode of ["first", "go"] as const) {
      expect(shifted(lanesOf(p, mode)), mode).toEqual({ "boil water": 1, "cook noodles": 1, "drain noodles": 1 });
    }
  });

  it("a one-row strand shifts on its own", () => {
    const p = planOf(t("sear"), t("toast nuts"), t("simmer", ["sear"]), t("serve", ["simmer", "toast nuts"]));
    expect(shifted(lanesOf(p))).toEqual({ "toast nuts": 1 });
  });

  it("water heading a pasta strand shifts with the pasta; a bare preheat stays on the main line", () => {
    const pasta = planOf(
      t("boil", [], { label: "boil salted water", off: true, est: 10 }),
      t("pasta", ["boil"], { label: "cook pasta", off: true, est: 9 }),
      t("sauce", [], { label: "make sauce", est: 10 }),
      t("finish", ["sauce"], { label: "finish sauce" }),
      t("toss", ["finish", "pasta"], { label: "toss pasta" }),
    );
    expect(shifted(lanesOf(pasta))).toEqual({ boil: 1, pasta: 1 });

    const bake = planOf(
      t("oven", [], { label: "preheat oven", off: true, est: 15 }),
      t("mix", [], { label: "mix batter" }),
      t("pour", ["mix"], { label: "pour batter" }),
      t("bake", ["pour", "oven"], { label: "bake cake", off: true, est: 30 }),
    );
    const sh = shapeOf(bake);
    expect(sh.strands.map((x) => [x.tasks, x.equipment])).toEqual([[["oven"], true]]);
    expect(shifted(lanesOf(bake))).toEqual({});
  });

  it("two strands at once stand two steps apart: the second takes the next lane over the rows they share", () => {
    const p = planOf(
      t("rice", [], { label: "cook rice", off: true, est: 20 }),
      t("pickle", [], { label: "pickle onions", est: 5 }),
      t("sear"),
      t("glaze", ["sear"]),
      t("plate", ["glaze", "rice", "pickle"]),
    );
    // Both go in at the plate: the one earlier in the recipe takes the first step.
    for (const mode of MODES) expect(shifted(lanesOf(p, mode)), mode).toEqual({ rice: 1, pickle: 2 });
  });

  it("a strand of a strand sits a step right of its parent", () => {
    const p = planOf(
      t("b0", [], { label: "make dough" }),
      t("b1", ["b0"], { label: "roll dough" }),
      t("f0", [], { label: "cook filling" }),
      t("b2", ["b1", "f0"], { label: "fill dough" }),
      t("m0"),
      t("m1", ["m0"]),
      t("m2", ["m1"]),
      t("m3", ["m2"]),
      t("serve", ["m3", "b2"]),
    );
    const sh = shapeOf(p);
    expect(sh.main).toEqual(["m0", "m1", "m2", "m3", "serve"]);
    expect(sh.strands.map((x) => [x.tasks, x.depth])).toEqual([
      [["b0", "b1", "b2"], 1],
      [["f0"], 2],
    ]);
    const lanes = lanesOf(p);
    expect([lanes.b0, lanes.b1, lanes.b2]).toEqual([1, 1, 1]);
    expect(lanes.f0).toBe(2);
  });

  it("a plan that ends twice: the chain that never joins stays on the main line, and nothing shifts", () => {
    const p = planOf(t("a"), t("b", ["a"]), t("x"), t("y", ["x"]));
    const sh = shapeOf(p);
    // The recipe's last task is the one latest in it: its chain is the main line, the other is loose.
    expect(sh.main).toEqual(["x", "y"]);
    expect(sh.loose).toEqual(["a", "b"]);
    expect(sh.strands).toEqual([]);
    expect(shifted(lanesOf(p))).toEqual({});
  });
});

describe("depth from the plan's structure, never its schedule", () => {
  /** Two ingredients beside a long dish, both going in at the plate; the braise waits on its chopping in As I go, the nuts on nothing. */
  const pair = () =>
    planOf(
      t("chop", [], { kind: "mise", label: "chop onions", est: 12 }),
      t("braise", ["chop"], { label: "braise onions", off: true, est: 25 }),
      t("nuts", [], { label: "toast nuts", est: 6 }),
      t("m0", [], { label: "sear lamb" }),
      t("m1", ["m0"], { label: "add spices" }),
      t("m2", ["m1"], { label: "add stock" }),
      t("m3", ["m2"], { label: "simmer lamb", off: true, est: 30 }),
      t("plate", ["m3", "braise", "nuts"], { label: "plate" }),
    );

  it("two ingredients at once keep the same depths in Prep first and As I go: the one earlier in the recipe takes the first step", () => {
    const p = pair();
    expect(shifted(lanesOf(p, "first"))).toEqual({ braise: 1, nuts: 2 });
    expect(shifted(lanesOf(p, "go"))).toEqual({ braise: 1, nuts: 2 });
  });

  it("…and keep them as the prep is ticked off and the cook goes on, in As I go", () => {
    const p = pair();
    for (let s = initialCookState("go"), n = 0; n < 40; n++) {
      const L = mealLines(planOf(...p.tasks), strip(p, s));
      for (const q of L.stops) {
        if (q.prep) continue;
        for (const id of q.mark.split("+")) {
          const want = id === "braise" ? 1 : id === "nuts" ? 2 : 0;
          expect(q.lane ?? 0, `${id} at ${s.pos}`).toBe(want);
        }
      }
      const after = next(p, s);
      if (after.pos === s.pos) break;
      s = after;
    }
  });

  it("two ingredients that go in at different joins: the one whose join comes first in the recipe is the first step", () => {
    const p = planOf(
      t("m0", [], { label: "sear beef" }),
      t("rice", [], { label: "cook rice", off: true, est: 20 }),
      t("pickle", [], { label: "pickle onions", est: 18 }),
      t("m1", ["m0", "pickle"], { label: "top beef" }),
      t("m2", ["m1"], { label: "glaze beef" }),
      t("plate", ["m2", "rice"], { label: "plate" }),
    );
    for (const mode of MODES) expect(shifted(lanesOf(p, mode)), mode).toEqual({ pickle: 1, rice: 2 });
  });

  it("a diamond: what needs the dish so far is the dish's own work, taken off and brought back, and stays on its line", () => {
    const p = planOf(
      t("base", [], { label: "sear pork" }),
      t("m1", ["base"], { label: "rest pork" }),
      t("m2", ["m1"], { label: "shred pork" }),
      t("s1", ["base"], { label: "make pan sauce" }),
      t("combine", ["m2", "s1"], { label: "toss pork in sauce" }),
    );
    expect(shapeOf(p).main).toEqual(["base", "m1", "m2", "combine"]);
    expect(shapeOf(p).strands).toEqual([]);
    for (const mode of MODES) expect(shifted(lanesOf(p, mode)), mode).toEqual({});
  });

  it("a run that starts on its own and then needs the dish: its own start steps right, joining where it needs the dish", () => {
    const p = planOf(
      t("base", [], { label: "sear pork" }),
      t("m1", ["base"], { label: "rest pork" }),
      t("m2", ["m1"], { label: "shred pork" }),
      t("s0", [], { label: "soak chiles", off: true, est: 15 }),
      t("s1", ["s0", "base"], { label: "blend sauce in pan" }),
      t("combine", ["m2", "s1"], { label: "toss pork in sauce" }),
    );
    expect(shapeOf(p).strands.map((x) => [x.tasks, x.join])).toEqual([[["s0"], "s1"]]);
    for (const mode of MODES) expect(shifted(lanesOf(p, mode)), mode).toEqual({ s0: 1 });
  });

  it("two strands sharing a first task: the first strand takes it, and what needs it from the other side stays on the line it joins", () => {
    const p = planOf(
      t("x", [], { label: "make stock", off: true, est: 30 }),
      t("s1", ["x"], { label: "cook rice in stock", off: true, est: 18 }),
      t("ma", [], { label: "brine chicken" }),
      t("mb", ["ma"], { label: "dry chicken" }),
      t("m0", ["mb"], { label: "sear chicken" }),
      t("m1", ["m0", "s1"], { label: "add rice" }),
      t("s2", ["x"], { label: "reduce stock" }),
      t("m2", ["m1", "s2"], { label: "pour over sauce" }),
      t("serve", ["m2"]),
    );
    expect(shapeOf(p).strands.map((x) => x.tasks)).toEqual([["x", "s1"]]);
    for (const mode of MODES) expect(shifted(lanesOf(p, mode)), mode).toEqual({ x: 1, s1: 1 });
  });

  it("main-chain tie: water never breaks it; the chain whose dish work starts earlier in the recipe is the main line", () => {
    const p = planOf(
      t("water", [], { label: "boil water", off: true, est: 10 }),
      t("sauce", [], { label: "make sauce", est: 12 }),
      t("pasta", ["water"], { label: "cook pasta", off: true, est: 9 }),
      t("toss", ["sauce", "pasta"], { label: "toss pasta" }),
    );
    expect(shapeOf(p).main).toEqual(["sauce", "toss"]);
    for (const mode of MODES) expect(shifted(lanesOf(p, mode)), mode).toEqual({ water: 1, pasta: 1 });
  });
});

describe("isEquipment, by rule", () => {
  const eq = (label: string) => isEquipment(t("x", [], { label }));
  it("readies equipment, water or a cooking fat, whatever the modifiers", () => {
    for (const l of [
      "preheat oven", "heat oven to 400", "Preheat the oven to 425°F", "preheat 400°F oven", "boil water", "boil poaching water",
      "Bring a large pot of salted water to a boil", "heat cast iron skillet", "heat Dutch oven", "preheat air fryer", "grease cake pan",
      "heat saucepan", "heat waffle iron", "heat oil in pan", "heat oil for beans", "heat butter and oil", "heat duck fat", "heat ghee",
      "heat olive oil", "prep oven and pans", "turn on broiler", "position oven rack", "line baking sheet", "heat pan with oil", "oil grates",
    ]) expect(eq(l), l).toBe(true);
  });
  it("does more than ready them: a second job, food added, food put in, or food heated", () => {
    for (const l of [
      "heat oil and fry shallots", "heat butter and sauté garlic", "boil water and add pasta", "grease pan and pour batter", "heat butter with sage",
      "warm oil with spices", "warm harissa oil", "heat garlic oil", "fill dish", "fill waffle iron", "boil water lemon", "heat chicken to boil", "heat broth", "heat tomato sauce",
      "warm tortillas", "warm chicken in broth", "bring beans to boil", "boil potatoes", "add boiling water", "reserve pasta water", "cover pot",
    ]) expect(eq(l), l).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Every stored meal
// ---------------------------------------------------------------------------

const cpx = (W: number, H: number) => Math.min(Math.max(W, H) / 960, Math.min(W, H) / 600);
/** The rooms the layout tests draw in: the whole cook's on the tablet, the opening's column, upright and a phone. */
const ROOMS = {
  sheet1280: { W: 1280 - 2 * 44 * cpx(1280, 800), H: 800 - 224 * cpx(1280, 800), c: cpx(1280, 800), narrow: false },
  opening1280: { W: 650 * cpx(1280, 800), H: 560, c: cpx(1280, 800), narrow: false },
  upright: { W: 800 - 2 * 44 * cpx(800, 1280), H: 900, c: cpx(800, 1280), narrow: true },
  phone: { W: 390 - 2 * 44 * cpx(390, 844), H: 600, c: cpx(390, 844), narrow: true },
};

const MODES = ["first", "go"] as const;
const corpus = timetableCorpus();
const oneDish = corpus.filter(({ plan }) => {
  const s = strip(plan, initialCookState("first"));
  return !s.asWritten && mealLines(plan, s, { opening: true }).oneDish;
});
const opening = (plan: CookPlan, mode: (typeof MODES)[number]) => mealLines(plan, strip(plan, initialCookState(mode)), { opening: true });
/** Cook task → lane, for a set of stops (prep, a mise row in As I go included, never shifts). */
const taskLanes = (L: MealLines, plan: CookPlan) => {
  const cook = new Set(plan.tasks.filter((x) => x.kind === "cook").map((x) => x.id));
  const out = new Map<string, number>();
  for (const q of L.stops) if (!q.prep) for (const id of q.mark.split("+")) if (cook.has(id)) out.set(id, q.lane ?? 0);
  return out;
};
const withoutLanes = (L: MealLines): MealLines => ({ ...L, stops: L.stops.map(({ lane: _lane, ...q }) => q) });

/** The rail's path as points: every end of a straight piece and of a bend. */
function railPoints(path: string): { x: number; y: number }[] {
  const n = path.match(/-?\d+(\.\d+)?(e-?\d+)?/g)!.map(Number);
  const cmds = path.match(/[MLQ]/g)!;
  const pts: { x: number; y: number }[] = [];
  let i = 0;
  for (const c of cmds) {
    if (c === "Q") i += 2;
    pts.push({ x: n[i], y: n[i + 1] });
    i += 2;
  }
  return pts;
}
/** Where the line runs down: each vertical piece's x and its top and foot. */
function railRuns(d: ListDrawing): { x: number; y0: number; y1: number }[] {
  const r = d.rail!;
  if (!r.path) return [{ x: r.x, y0: r.y0, y1: r.y1 }];
  const pts = railPoints(r.path);
  const out: { x: number; y0: number; y1: number }[] = [];
  for (let k = 1; k < pts.length; k++) if (Math.abs(pts[k].x - pts[k - 1].x) < 1e-6) out.push({ x: pts[k].x, y0: Math.min(pts[k - 1].y, pts[k].y), y1: Math.max(pts[k - 1].y, pts[k].y) });
  return out;
}
const wordsLeft = (d: ListDrawing, r: ListRow) => d.cols.label + (r.indent ?? 0);

describe("every stored meal drawn as one dish", () => {
  it("covers the shifting cases: one-dish plans that shift and ones that do not", () => {
    const lanes = oneDish.map(({ plan }) => Math.max(0, ...taskLanes(opening(plan, "first"), plan).values()));
    expect(oneDish.length).toBeGreaterThan(10);
    expect(lanes.filter((l) => l >= 1).length).toBeGreaterThan(2);
    expect(lanes.filter((l) => l === 0).length).toBeGreaterThan(3);
  });

  it("which rows shift, and how far, is the same in Prep first and As I go", () => {
    for (const { name, plan } of oneDish) {
      expect(Object.fromEntries(taskLanes(opening(plan, "go"), plan)), name).toEqual(Object.fromEntries(taskLanes(opening(plan, "first"), plan)));
    }
  });

  it("a row keeps its lane through the cook: done, in hand and to come", () => {
    for (const { name, plan } of oneDish) {
      for (const mode of MODES) {
        const lanes = taskLanes(opening(plan, mode), plan);
        if (![...lanes.values()].some((l) => l > 0)) continue;
        for (let s = initialCookState(mode), n = 0; n < 200; n++) {
          const L = mealLines(plan, strip(plan, s));
          for (const [id, l] of taskLanes(L, plan)) expect(l, `${name} (${mode}) at ${s.pos}: ${id}`).toBe(lanes.get(id) ?? 0);
          const after = next(plan, s);
          if (after.pos === s.pos) break;
          s = after;
        }
      }
    }
  }, 60_000);

  it("at every room, at the opening and mid-cook: a shifted row's dot stands clear of its words, its words clear of the minutes, and the line runs through no row's words", () => {
    let shiftedRows = 0;
    for (const { name, plan } of oneDish) {
      for (const mode of MODES) {
        const states = [initialCookState(mode)];
        for (let k = 0; k < 4; k++) states.push(next(plan, states[states.length - 1]));
        for (const [i, st] of states.entries()) {
          const L = i === 0 ? opening(plan, mode) : mealLines(plan, strip(plan, st));
          for (const [room, g] of Object.entries(ROOMS)) {
            const d = layoutMealLines(L, g, measure) as ListDrawing;
            const where = `${name} (${mode}) at ${st.pos}, ${room}`;
            expect(d.form, where).toBe("list");
            const steps = d.rows.filter((r) => r.kind === "step");
            const minW = Math.max(0, ...steps.map((r) => (r.minutes ? measure(r.minutes, d.type.meta, 500) : 0)));
            for (const r of steps) {
              const dotR = r.state === "now" ? d.dotR * 1.25 : d.dotR;
              const dotX = d.cols.dot + (r.indent ?? 0);
              if (r.indent) {
                shiftedRows++;
                expect(r.indent / (SHIFT_STEP * g.c), where).toBeCloseTo(Math.round(r.indent / (SHIFT_STEP * g.c)), 9);
              }
              expect(dotX + dotR, `${where}: ${r.lines.join(" ")}'s dot into its words`).toBeLessThan(wordsLeft(d, r));
              for (const ln of r.lines) {
                const end = wordsLeft(d, r) + measure(ln, d.type.label, 600);
                expect(end, `${where}: ${ln} past its room`).toBeLessThanOrEqual(d.width + 0.5);
                if (minW) expect(end, `${where}: ${ln} into the minutes`).toBeLessThanOrEqual(d.width - minW + 0.5);
              }
            }
            for (const r of d.rows.filter((x) => x.kind === "break")) {
              for (const ln of r.lines) expect(wordsLeft(d, r) + measure(ln, d.type.ruled, 500), `${where}: a break's words past the room`).toBeLessThanOrEqual(d.width + 0.5);
            }
            if (!d.rail) continue;
            // The line runs down only beside words: every row it passes has its words right of it.
            const half = (1.2 * g.c) / 2;
            for (const run of railRuns(d)) {
              for (const r of d.rows) {
                if (r.kind === "done" || r.y + r.h <= run.y0 + 1e-6 || r.y >= run.y1 - 1e-6) continue;
                expect(run.x + half, `${where}: the line through ${r.lines.join(" ")}`).toBeLessThan(wordsLeft(d, r));
              }
            }
            // And through every step's own dot.
            if (d.rail.path) {
              const pts = railPoints(d.rail.path);
              for (const r of steps) expect(pts.some((p) => Math.abs(p.x - (d.cols.dot + (r.indent ?? 0))) < 1e-6 && Math.abs(p.y - r.dotY!) < 1e-6), `${where}: the line misses ${r.key}`).toBe(true);
            }
          }
        }
      }
    }
    expect(shiftedRows).toBeGreaterThan(20);
  }, 60_000);

  it("the shift moves nothing down the list: every row keeps its place where its words keep their line count, and the minutes stay in their one column", () => {
    for (const { name, plan } of oneDish) {
      for (const mode of MODES) {
        const L = opening(plan, mode);
        for (const [room, g] of Object.entries(ROOMS)) {
          const d = layoutMealLines(L, g, measure) as ListDrawing;
          const before = layoutMealLines(withoutLanes(L), g, measure) as ListDrawing;
          expect(d.cols, `${name} ${room}`).toEqual(before.cols);
          d.rows.forEach((r, i) => {
            const b = before.rows[i];
            expect([r.kind, r.key, r.minutes], `${name} ${room}`).toEqual([b.kind, b.key, b.minutes]);
            if (r.lines.length === b.lines.length && d.rows.slice(0, i).every((x, j) => x.lines.length === before.rows[j].lines.length)) expect(r.y, `${name} ${room}: ${r.key}`).toBeCloseTo(b.y, 9);
          });
        }
      }
    }
  });

  it("a one-dish plan with nothing to shift lays out exactly as before: no lanes, a straight rail, no row stepped right", () => {
    let still = 0;
    for (const { name, plan } of oneDish) {
      for (const mode of MODES) {
        const L = opening(plan, mode);
        if (L.stops.some((q) => q.lane)) continue;
        still++;
        for (const g of Object.values(ROOMS)) {
          const d = layoutMealLines(L, g, measure) as ListDrawing;
          expect(d, name).toEqual(layoutMealLines(withoutLanes(L), g, measure));
          expect(d.rail?.path, name).toBeUndefined();
          expect(d.rows.some((r) => r.indent), name).toBe(false);
        }
      }
    }
    expect(still).toBeGreaterThan(10);
  });

  it("a meal of several dishes never shifts, in either form", () => {
    for (const { name, plan } of corpus) {
      for (const mode of MODES) {
        const s = strip(plan, initialCookState(mode));
        if (s.asWritten) continue;
        const L = mealLines(plan, s, { opening: true });
        if (L.oneDish) continue;
        expect(L.stops.some((q) => q.lane), name).toBe(false);
      }
    }
  });
});

describe("a shifted row's long name wraps in the width left to it", () => {
  it("on a phone, a long name on a strand two steps right wraps a line sooner, and every line keeps clear of the minutes", () => {
    const long = "brown the butter slowly with the sage leaves";
    const p = planOf(
      t("rice", [], { label: "cook rice", off: true, est: 20 }),
      t("pickle", [], { label: long, est: 5 }),
      t("sear"),
      t("glaze", ["sear"]),
      t("plate", ["glaze", "rice", "pickle"]),
    );
    const L = opening(p, "first");
    const q = L.stops.find((x) => x.label.toLowerCase() === long)!;
    expect(q.lane).toBeGreaterThanOrEqual(1);
    const d = layoutMealLines(L, ROOMS.phone, measure) as ListDrawing;
    const flat = layoutMealLines(withoutLanes(L), ROOMS.phone, measure) as ListDrawing;
    const r = d.rows.find((x) => x.key === q.key)!;
    const b = flat.rows.find((x) => x.key === q.key)!;
    expect(r.indent).toBeCloseTo(q.lane! * SHIFT_STEP * ROOMS.phone.c, 9);
    expect(r.lines.length).toBeGreaterThanOrEqual(b.lines.length);
    const minW = measure(r.minutes!, d.type.meta, 500);
    for (const ln of r.lines) expect(wordsLeft(d, r) + measure(ln, d.type.label, 600)).toBeLessThanOrEqual(d.width - minW + 0.5);
  });
});

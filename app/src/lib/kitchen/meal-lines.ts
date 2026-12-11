/**
 * The whole meal as lines and stations (look-ahead slice 2; 2026-11-22,
 * DECISIONS "The whole meal is drawn as lines and stations…"; the approved
 * prototype's `linesTry`): what the
 * sheet's whole cook and the opening draw, before any measuring.
 *
 * - One column per dish (the plan's `branch`), named at its head. On each, the
 *   dish's stops in cook order: a job for the hands (a filled dot), or where
 *   something goes in to cook (a hollow dot, said with its verb: "roasts",
 *   "oven heats"), the line drawn heavy while it cooks.
 * - Breaks (`Strip.stretches[].free`): ruled gaps across the board, on the
 *   compressed scale confirmed for the lanes (`breakRows`).
 * - A step two dishes share sits on both lines (`also`): derived from the
 *   plan's structure, not the step's name: the step needs a cook task of the
 *   other dish, and a later step of that dish needs it (its line runs through).
 * - The lines meet: a dish whose line ends where a later step needs it bends
 *   into that step (`joins`); the last step takes every line still open.
 * - Runs: hand jobs back to back on one dish, with no cooking or break between,
 *   which the layout may fold into one named stop ("Blend tahini", "then 9 more
 *   steps") when they cannot each keep a label.
 * - Where the cook stands: done work folds (`state` "done"), the step in hand is
 *   "now", a pot still cooking from before is "running".
 *
 * Everything is derived from what a stored plan carries (task `branch`,
 * `needs`, `kind`, `minutes`, `label`) through the strip's marks, so no plan
 * changes. Pure: no DOM, no measuring.
 */

import type { CookPlan, CookTask } from "./cook-plan";
import type { Strip, StripMark } from "./cook-strip";
import { timeline } from "./cook-schedule";
import { phrase } from "./timetable-model";

/** The plan's catch-all strand: a column the plan never named as a dish. */
export const CATCH_ALL = "Cook";

/** The compressed scale (DECISIONS 2026-11-22, "Yes, keep these steps"): up to 5 minutes 1 row, 6 to 15 1.25, 16 to 30 1.6, longer 1.9. */
export function breakRows(minutes: number): number {
  if (minutes <= 5) return 1;
  if (minutes <= 15) return 1.25;
  if (minutes <= 30) return 1.6;
  return 1.9;
}

export type StopState = "done" | "now" | "running" | "ahead";

export interface LineStop {
  /** The strip mark's key (a prep card split across dishes is `${key}#${dish}`). */
  key: string;
  /** The mark's own key, what a read and Go go by. */
  mark: string;
  /** Where Go takes the cook. */
  screen: number;
  /** Its column, and any other column it sits on (a shared step). */
  col: number;
  also: number[];
  /** Columns whose lines end by bending into this stop. */
  joins: number[];
  /** Something that cooks by itself once it goes in. */
  pot: boolean;
  /** The step's own words, capitalised: what a list row and a read say. */
  label: string;
  /** What the stop says on its line: the label for hands, the cooking verb for a pot ("roasts", "oven heats"). */
  words: string;
  /** Its minutes as the line says them: null for a pot a break already counts. */
  minutes: number | null;
  /** The step's minutes, always (a list row's column). */
  span: number;
  start: number;
  end: number;
  state: StopState;
  /** Up-front prep (a prep page's or the Prep screen's jobs). */
  prep: boolean;
  /**
   * One dish only: how many steps right its row sits in the list (DS v1.68, "the shift right"), set
   * only where it is 1 or more. A separate ingredient's rows step right until the row that takes it in.
   */
  lane?: number;
}

export interface LineColumn {
  /** The dish as the plan names it. */
  dish: string;
  /** Its head's words; the catch-all strand has none. */
  name: string | null;
}

export interface LineBreak {
  /** The stretch it follows (`Strip.stretches`). */
  stretch: number;
  /** From when the hands come free (or now, inside it) to the next stretch's first start. */
  from: number;
  to: number;
  minutes: number;
  /** Its height on the compressed scale, in rows. */
  rows: number;
}

export interface LineRun {
  col: number;
  /** Its stops' keys, in order; the first names it. */
  keys: string[];
}

export interface MealLines {
  columns: LineColumn[];
  /** Every stop in cook order (done first, then running, then by start). */
  stops: LineStop[];
  breaks: LineBreak[];
  /** Runs of two or more that may fold. */
  runs: LineRun[];
  /** Whether the meal is one dish: drawn as a list in every shape. */
  oneDish: boolean;
  /** After the last break, how long the rest takes and how many dishes are going ("then the last 27 min: four things going"). */
  finish: { minutes: number; going: number; afterLong: boolean } | null;
  /** The clock's minute the drawing reads (a running pot counts down from it). */
  now: number;
  total: number;
}

const EPS = 1e-3;
/** A break this long or longer makes the finish read "then the last …". */
const LONG_BREAK = 20;

const capFirst = (t: string) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : t);
const clean = (t: string) => t.replace(/\s*\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();

/** Cooking verbs a pot says itself by (the drawing's list, and the plan's two-word ones). */
const COOK_VERBS = new Set([
  "roast", "simmer", "heat", "preheat", "rest", "boil", "broil", "crisp", "cook", "bake", "fry", "steam", "chill",
  "marinate", "soak", "rise", "proof", "braise", "toast", "reduce", "cool", "sear", "brown", "melt", "warm", "poach",
  "grill", "air fry", "drain", "temper", "brine", "dry-brine", "pickle", "stand", "char",
]);

/** The third person: "roast" → "roasts", "fry" → "fries", "air fry" → "air fries", "preheat" → "heats". */
function third(verb: string): string {
  const v = verb === "preheat" ? "heat" : verb;
  const parts = v.split(" ");
  const w = parts[parts.length - 1];
  const s = /(s|sh|ch|x|z)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`;
  return [...parts.slice(0, -1), s].join(" ");
}

/**
 * What a pot says on its dish's line: its verb alone, the prototype's short
 * form ("roasts", "heats", "boils"; DS v1.63), since the dish's name heads the
 * column and the stop sits on its line. The one exception is the oven: a bare
 * "heats" would not say what heats, so a pot that heats the oven says "oven
 * heats". A label with no cooking verb says "cooks".
 */
export function potWords(label: string, dish: string | null): string {
  const p = phrase(label, dish, true);
  if (!COOK_VERBS.has(p.verb)) return /\boven\b/i.test(label) ? "oven heats" : "cooks";
  const v = p.verb === "preheat" ? "heat" : p.verb;
  if (p.object.some((w) => /^ovens?$/i.test(w))) return "oven heats";
  return third(v);
}

/** The three-part input: the plan, its timed strip, and whether this is the opening (nothing in hand yet). */
export function mealLines(plan: CookPlan, s: Strip, opts: { opening?: boolean } = {}): MealLines {
  const opening = opts.opening === true;
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const dishOfTask = (id: string) => byId.get(id)?.branch || CATCH_ALL;
  const now = opening ? 0 : s.now;

  // Up-front prep: Prep first's pages (one mark per card) or As I go's "before you start" cards.
  // A card's jobs go to their own dishes' lines, so a card spanning dishes splits.
  const prepCards = (s.prepMarks ?? []).flatMap((m) => {
    const groups = new Map<string, string[]>();
    for (const id of m.tasks) {
      const d = dishOfTask(id);
      groups.set(d, [...(groups.get(d) ?? []), id]);
    }
    const split = groups.size > 1;
    return [...groups.entries()].map(([dish, ids]) => ({ m, dish, ids, key: split ? `${m.key}#${dish}` : m.key }));
  });
  const steps = s.marks.filter((m) => m.key !== "prep");

  const stateOf = (m: StripMark): StopState => {
    if (opening) return "ahead";
    if (m.state === "in-hand") return "now";
    if (m.state === "running") return "running";
    if (m.state === "done") return "done";
    return "ahead";
  };

  const frees = s.stretches.flatMap((st, k) => (st.free ? [{ stretch: k, ...st.free }] : []));
  const covered = (a: number, b: number) => frees.some((f) => f.from < b - EPS && f.to > a + EPS);

  interface Draft extends Omit<LineStop, "col" | "also" | "joins"> {
    dish: string;
    after: string[];
    order: number;
  }
  const drafts: Draft[] = [];
  for (const { m, dish, ids, key } of prepCards) {
    const labels = ids.map((id) => byId.get(id)?.label || "").filter(Boolean);
    const label = capFirst(clean(labels.join(", ") || m.label));
    const span = Math.max(1, Math.round(m.end - m.start));
    drafts.push({
      key, mark: m.key, screen: m.screen, dish, after: [], pot: false, label, words: label,
      minutes: span, span, start: m.start, end: m.end, state: stateOf(m), prep: true, order: drafts.length,
    });
  }
  for (const m of steps) {
    const dish = m.strand || CATCH_ALL;
    const label = capFirst(clean(m.label));
    const span = Math.max(1, Math.round(m.end - m.start));
    drafts.push({
      key: m.key, mark: m.key, screen: m.screen, dish, after: m.after ?? [], pot: m.pot, label,
      words: m.pot ? potWords(m.label, dish === CATCH_ALL ? null : dish) : label,
      minutes: m.pot && covered(m.start, m.end) ? null : span,
      span, start: m.start, end: m.end, state: stateOf(m), prep: false, order: drafts.length,
    });
  }

  // Cook order: done, then running, then the rest by start (prep before a step starting with it).
  const rank = (d: Draft) => (d.state === "done" ? 0 : d.state === "running" ? 1 : 2);
  drafts.sort((a, b) => rank(a) - rank(b) || a.start - b.start || Number(b.prep) - Number(a.prep) || a.screen - b.screen || a.order - b.order);

  // Columns: in the order each dish first goes on the heat in the Prep first schedule (ties in plan order), so
  // they hold still when the prep mode changes; dishes never cooked (a slaw tossed, a dressing made) after, in
  // plan order.
  const present = new Set(drafts.map((d) => d.dish));
  const firstCook = new Map<string, number>();
  for (const sl of timeline(plan, "first", new Set()).slots) {
    if (sl.task.kind !== "cook") continue;
    const d = sl.task.branch || CATCH_ALL;
    if (!firstCook.has(d) || sl.start < firstCook.get(d)!) firstCook.set(d, sl.start);
  }
  const planAt = new Map<string, number>();
  plan.tasks.forEach((t, i) => {
    const d = t.branch || CATCH_ALL;
    if (!planAt.has(d)) planAt.set(d, i);
  });
  const order = [...present].sort((x, y) => {
    const fx = firstCook.get(x) ?? Infinity;
    const fy = firstCook.get(y) ?? Infinity;
    return fx - fy || (planAt.get(x) ?? 0) - (planAt.get(y) ?? 0);
  });
  const dishes = order;
  const colOf = new Map(dishes.map((d, i) => [d, i]));
  const columns: LineColumn[] = dishes.map((d) => ({ dish: d, name: d === CATCH_ALL ? null : d }));

  // One dish: a separate ingredient's rows step right until the row that takes it in (DS v1.68).
  const lanes = columns.length <= 1 ? listLanes(plan, s) : null;
  const stops: LineStop[] = drafts.map((d) => {
    const lane = d.prep ? 0 : (lanes?.get(d.key) ?? 0);
    return {
      key: d.key, mark: d.mark, screen: d.screen, col: colOf.get(d.dish)!, also: [], joins: [], pot: d.pot, label: d.label,
      words: d.words, minutes: d.minutes, span: d.span, start: d.start, end: d.end, state: d.state, prep: d.prep,
      ...(lane > 0 ? { lane } : {}),
    };
  });
  const afterOf = new Map(drafts.map((d) => [d.key, d.after]));
  const indexOf = new Map(stops.map((q, i) => [q.key, i]));
  const colOfKey = (k: string) => {
    const i = indexOf.get(k);
    return i === undefined ? undefined : stops[i].col;
  };

  // Shared steps: a step needing a cook task of another dish whose later step needs it.
  stops.forEach((q, i) => {
    if (q.prep) return;
    const needsFrom = new Set((afterOf.get(q.key) ?? []).map(colOfKey).filter((c): c is number => c !== undefined && c !== q.col));
    for (const c of needsFrom) {
      // The meal's last step needs everything: needing this one there is the lines meeting, not a share.
      const through = stops.some((o, j) => j > i && j < stops.length - 1 && o.col === c && (afterOf.get(o.key) ?? []).includes(q.key));
      if (through) q.also.push(c);
    }
    q.also.sort((a, b) => a - b);
  });

  // Joins: a dish whose line ends where a later step needs it bends into that step.
  const lastOf = (c: number) => {
    for (let j = stops.length - 1; j >= 0; j--) if (stops[j].col === c || stops[j].also.includes(c)) return j;
    return -1;
  };
  const joined = new Set<number>();
  stops.forEach((q, i) => {
    if (q.prep) return;
    for (const k of afterOf.get(q.key) ?? []) {
      const c = colOfKey(k);
      if (c === undefined || c === q.col || q.also.includes(c) || joined.has(c)) continue;
      if (lastOf(c) < i) {
        q.joins.push(c);
        joined.add(c);
      }
    }
  });
  // The last step takes every line still open: the lines meet at the end.
  const last = stops[stops.length - 1];
  if (last && columns.length > 1) {
    const li = stops.length - 1;
    for (let c = 0; c < columns.length; c++) {
      if (c === last.col || last.also.includes(c) || joined.has(c)) continue;
      if (lastOf(c) < li) {
        last.joins.push(c);
        joined.add(c);
      }
    }
  }
  stops.forEach((q) => q.joins.sort((a, b) => a - b));
  // Where the lines meet, the step says itself in full ("Rest and serve", not "rests"), under the bar.
  if (last && last.joins.length > 0) last.words = last.label;

  // Breaks still to come (or the part of one the cook is in).
  const breaks: LineBreak[] = frees
    .map((f) => {
      const from = Math.max(f.from, now);
      const minutes = f.from >= now ? f.minutes : Math.max(1, Math.floor(f.to - now));
      return { stretch: f.stretch, from, to: f.to, minutes, rows: breakRows(minutes) };
    })
    .filter((b) => b.to - b.from > EPS);

  const runs = runsOf(stops, columns.length, breaks, 0);

  // After the last break: how long, and how many dishes are going.
  const lastFree = frees[frees.length - 1];
  let finish: MealLines["finish"] = null;
  if (lastFree && lastFree.to > now) {
    const going = new Set(stops.filter((q) => q.state !== "done" && q.end > lastFree.to + EPS).flatMap((q) => [q.col, ...q.also]));
    finish = { minutes: Math.max(1, Math.round(s.totalMinutes - lastFree.to)), going: going.size, afterLong: frees.some((f) => f.minutes >= LONG_BREAK) };
  }

  return {
    columns,
    stops,
    breaks,
    runs: runs.filter((r) => r.keys.length > 1),
    oneDish: columns.length <= 1,
    finish,
    now,
    total: s.totalMinutes,
  };
}

/**
 * Runs: jobs back to back on one dish, none in hand, shared or joined, with no break between, and
 * no cooking between unless it is shorter than `potUnder` minutes (the fit ladder's last level,
 * where a short pot joins the run it is part of, as the prototype's coarsest level). Every run is
 * returned, a lone stop included; a run of one never folds.
 */
export function runsOf(stops: LineStop[], columns: number, breaks: LineBreak[], potUnder: number): LineRun[] {
  const runs: LineRun[] = [];
  for (let c = 0; c < columns; c++) {
    let cur: LineStop[] | null = null;
    for (const q of stops) {
      if (q.state === "done" || q.state === "running") continue;
      if (q.col !== c) {
        if (q.also.includes(c)) cur = null;
        continue;
      }
      const short = q.pot && q.end - q.start < potUnder;
      const foldable = (!q.pot || short) && q.state === "ahead" && q.also.length === 0 && q.joins.length === 0;
      if (!foldable) {
        cur = null;
        continue;
      }
      const prev = cur ? cur[cur.length - 1] : null;
      // A break between them starts after `prev` begins and before `q` does: one starting as `q` goes in
      // (a short pot opening it) follows `q`, so `q` still joins the run.
      const breakBetween = prev ? breaks.some((b) => b.from >= prev.start - EPS && b.from < q.start - EPS) : true;
      if (prev && !breakBetween) cur!.push(q);
      else {
        cur = [q];
        runs.push({ col: c, keys: [] });
      }
      runs[runs.length - 1].keys = cur!.map((x) => x.key);
    }
  }
  return runs;
}

// ---------------------------------------------------------------------------
// The shift right (one dish; DS v1.68)
// ---------------------------------------------------------------------------

/*
 * A one-dish recipe keeps its one line and its list; where it starts on a separate ingredient (the
 * pasta and its water beside the sauce), that ingredient's rows step right until the row where it
 * goes into the dish, and the line jogs right with them and back.
 *
 * Read from the plan's `needs` alone, over its cook tasks (mise is done before or around the cook
 * and never needs a cook task, so the cook tasks' needs among themselves are the dish's shape):
 * - **The main chain** is the longest run of cook tasks, each needing the one before, that ends
 *   at the recipe's last task. Equipment and water ("preheat oven", "boil water") count for
 *   nothing in that length, so the dish wins over its oven, and they never break a tie: of two
 *   chains as long, the main one is the one whose dish work starts earlier in the recipe.
 * - **A side strand** is what a main-chain task needs that is not on the chain: the longest such
 *   run ending at that need, found the same way. The task that needs it is where it **joins**.
 *   A strand can have strands of its own (nesting).
 * - **A strand needs nothing already on a line.** From the first task of a run that needs the
 *   dish so far (the pork seared, then its pan sauce: the dish's own work, taken off and brought
 *   back) or another strand's task (two strands sharing a first task), the run stays on the line
 *   it joins; what it started on its own before that is a strand joining there.
 * - **Equipment or water alone** (every task of a strand) is not an ingredient: it takes the place
 *   of the chain it feeds. So a bare "preheat oven" stays on the main line, and "boil water"
 *   shifts with the pasta it is for, since it is the head of that strand's own chain.
 * - A chain that never joins (the plan ends twice) is left on the main line.
 * - **How far right** comes from the structure too: a strand is one step right of the line it
 *   joins, a strand of a strand two. Two strands that could be under way at once (their spans,
 *   from a strand's first task to its join, overlap in the Prep first or the As I go schedule as
 *   the plan sets them, nothing done) stand a step apart: the one whose join comes first in the
 *   recipe (then whose first task does) keeps the nearer step. So depths never change with the
 *   prep mode, with prep ticked off, or as the cook goes on.
 *
 * Only rows holding a cook task shift; prep (mise) rows stay left in both prep modes, so which
 * rows shift is the same in Prep first and As I go. What differs is the order they fall in.
 */

/**
 * One step right, cpx: the Design System's `--space-4` (17.6 cpx, 23 px on the wide tablet). It is
 * the largest spacing step that still fits between a row's dot and its words (25 cpx apart), so a
 * strand's line can pass a main-line row without running through its words.
 */
export const SHIFT_STEP = 17.6;

export interface Strand {
  id: number;
  /** 1 for a strand off the main chain, 2 for a strand off that, and so on. */
  depth: number;
  /** The strand it hangs off; null for the main chain. */
  parent: number | null;
  /** Its own chain's cook tasks, first to last. */
  tasks: string[];
  /** The task on its parent's line that takes it in. */
  join: string;
  /** Every task is equipment or water: not shifted. */
  equipment: boolean;
}

export interface Shape {
  /** The main chain's cook tasks, first to last. */
  main: string[];
  strands: Strand[];
  /** Cook tasks that never reach the last task (the plan ends twice). */
  loose: string[];
  /** The cook tasks are one straight chain: nothing to shift. */
  straight: boolean;
}

/** What readying is said with: "preheat", "bring … to a boil", "grease", "turn on", "position". */
const READY = new Set(["preheat", "heat", "boil", "bring", "warm", "prep", "prepare", "grease", "oil", "line", "light", "set", "setup", "position"]);
/** Equipment and water: what a readying task readies, whatever is said of it ("cast iron skillet", "400°F oven"). */
const THING = new Set([
  "oven", "ovens", "broiler", "grill", "grills", "grate", "grates", "water", "pan", "pans", "saucepan", "skillet", "wok", "pot", "pots",
  "griddle", "iron", "fryer", "steamer", "coals", "bath", "sheet", "sheets", "tray", "trays", "tin", "tins", "dish", "rack", "racks",
]);
/** The cooking fats, readied as a pan is ("heat oil", "heat duck fat")… */
const FAT = new Set(["oil", "butter", "fat", "fats", "ghee", "lard", "shortening"]);
/** …when what is said of them is only what kind of fat they are: "harissa oil" or "garlic oil" is a flavoured oil, an ingredient. */
const FAT_KIND = new Set(["olive", "vegetable", "canola", "neutral", "frying", "cooking", "duck", "bacon", "pan", "peanut", "sunflower", "unsalted", "salted"]);
/** A clause's head is a thing to ready: equipment or water, or a cooking fat said only by its kind. */
function readies(words: string[]): boolean {
  const head = words.at(-1);
  if (!head) return false;
  if (THING.has(head)) return true;
  return FAT.has(head) && words.slice(0, -1).every((w) => FAT_KIND.has(w) || FAT.has(w));
}
/** Where a clause's purpose or place starts: "heat oil for beans", "heat oil in pan", "heat oven to 400". */
const TAIL = new Set(["for", "in", "into", "on", "over", "to", "until", "at", "with"]);

/**
 * A task that only readies equipment, water or a cooking fat, by its label: "preheat oven", "boil
 * water", "heat cast iron skillet", "heat oil for beans". By rule over the whole label: it opens with
 * a readying verb, and every clause ("heat butter and oil") names a thing to ready at its head, so a
 * second job ("heat oil and fry shallots"), food added ("heat butter with sage") or food heated
 * ("heat broth") is not equipment.
 */
export function isEquipment(t: CookTask): boolean {
  const words = t.label
    .toLowerCase()
    .replace(/turn on\b/g, "heat")
    .replace(/[^a-z0-9°\s,&]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !/^(the|a|an)$/.test(w));
  if (!READY.has(words[0] ?? "")) return false;
  const clauses: string[][] = [[]];
  for (const w of words.slice(1)) {
    if (w === "and" || w === "then" || w === "&" || w === ",") clauses.push([]);
    else clauses[clauses.length - 1].push(...w.split(",").filter(Boolean));
  }
  return clauses.every((c) => {
    const cut = c.findIndex((w) => TAIL.has(w));
    if (!readies(cut < 0 ? c : c.slice(0, cut))) return false;
    // "with" adds something: only another thing to ready ("heat pan with oil") keeps it equipment.
    return !(cut >= 0 && c[cut] === "with" && !readies(c.slice(cut + 1)));
  });
}

const shapes = new WeakMap<CookPlan, Shape>();

/** The dish's shape: its main chain and the strands that join it. */
export function shapeOf(plan: CookPlan): Shape {
  const got = shapes.get(plan);
  if (got) return got;
  const cook = plan.tasks.filter((t) => t.kind === "cook");
  const at = new Map(plan.tasks.map((t, i) => [t.id, i]));
  const byId = new Map(cook.map((t) => [t.id, t]));
  const preds = (id: string) => (byId.get(id)?.needs ?? []).filter((n) => byId.has(n));
  const needed = new Set(cook.flatMap((t) => preds(t.id)));
  const sinks = cook.filter((t) => !needed.has(t.id));
  const straight = cook.every((t) => preds(t.id).length <= 1) && sinks.length <= 1 && needed.size === Math.max(0, cook.length - 1);
  const owner = new Map<string, number>(); // task → line: 0 is the main chain, else a strand's id
  const dish = (id: string) => !isEquipment(byId.get(id)!);
  const never = plan.tasks.length;

  // A chain's worth: its dish tasks, then how early its first dish task is in the recipe.
  type Best = { dish: number; first: number; prev: string | null };
  const better = (a: Best, b: Best) => a.dish - b.dish || b.first - a.first;
  /** The best chain of unowned tasks ending at `end`, first to last. */
  const chainTo = (end: string): string[] => {
    const memo = new Map<string, Best>();
    const visit = (id: string): Best => {
      const got = memo.get(id);
      if (got) return got;
      const w = dish(id) ? 1 : 0;
      const self = w ? (at.get(id) ?? never) : never;
      let best: Best = { dish: w, first: self, prev: null };
      for (const p of preds(id)) {
        if (owner.has(p)) continue;
        const up = visit(p);
        const sc: Best = { dish: up.dish + w, first: up.dish ? up.first : self, prev: p };
        if (best.prev === null || better(sc, best) > 0) best = sc;
      }
      memo.set(id, best);
      return best;
    };
    visit(end);
    const out: string[] = [];
    for (let id: string | null = end; id; id = memo.get(id)!.prev) out.unshift(id);
    return out;
  };

  const strands: Strand[] = [];
  let main: string[] = [];
  const loose: string[] = [];
  if (sinks.length) {
    // The recipe's last task: the sink latest in the recipe.
    const last = sinks.reduce((a, b) => ((at.get(b.id) ?? 0) > (at.get(a.id) ?? 0) ? b : a));
    main = chainTo(last.id);
    for (const id of main) owner.set(id, 0);
    const queue: { chain: string[]; id: number; depth: number }[] = [{ chain: main, id: 0, depth: 0 }];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const taker of cur.chain) {
        for (const need of preds(taker)) {
          if (owner.has(need)) continue;
          const chain = chainTo(need);
          // From its first task that needs something already on a line, the run is that line's own work.
          const k = chain.findIndex((x) => preds(x).some((p) => owner.has(p)));
          const own = k < 0 ? chain : chain.slice(0, k);
          const back = k < 0 ? [] : chain.slice(k);
          for (const x of back) owner.set(x, cur.id);
          if (back.length) queue.push({ chain: back, id: cur.id, depth: cur.depth });
          if (!own.length) continue;
          const id = strands.length + 1;
          for (const x of own) owner.set(x, id);
          strands.push({ id, depth: cur.depth + 1, parent: cur.id === 0 ? null : cur.id, tasks: own, join: k < 0 ? taker : chain[k], equipment: own.every((x) => !dish(x)) });
          queue.push({ chain: own, id, depth: cur.depth + 1 });
        }
      }
    }
    for (const t of cook) if (!owner.has(t.id)) loose.push(t.id);
  }
  const shape = { main, strands, loose, straight };
  shapes.set(plan, shape);
  return shape;
}

const lanesByPlan = new WeakMap<CookPlan, Map<string, number>>();

/**
 * How many steps right each cook task sits (tasks on the main line are not named), from the plan
 * alone: the same in both prep modes and through the whole cook.
 */
export function taskLanes(plan: CookPlan): Map<string, number> {
  const got = lanesByPlan.get(plan);
  if (got) return got;
  const lane = new Map<string, number>();
  lanesByPlan.set(plan, lane);
  const shape = shapeOf(plan);
  if (shape.strands.length === 0) return lane;
  const at = new Map(plan.tasks.map((t, i) => [t.id, i]));
  const byId = new Map(shape.strands.map((x) => [x.id, x]));
  // An equipment strand takes the place of the chain it feeds: its tasks belong to its nearest non-equipment ancestor.
  const home = (x: Strand): Strand | null => {
    let cur: Strand | null = x;
    while (cur && cur.equipment) cur = cur.parent === null ? null : byId.get(cur.parent)!;
    return cur;
  };
  const tasksOf = new Map<number, string[]>();
  for (const x of shape.strands) {
    const h = home(x);
    if (h) tasksOf.set(h.id, [...(tasksOf.get(h.id) ?? []), ...x.tasks]);
  }
  // Each strand's span, first task to join, in the two schedules the plan sets with nothing done.
  const schedules = (["first", "go"] as const).map((m) => new Map(timeline(plan, m, new Set()).slots.map((sl) => [sl.task.id, sl])));
  const spanIn = (x: Strand, sch: Map<string, { start: number; end: number }>): [number, number] | null => {
    const slots = (tasksOf.get(x.id) ?? []).map((id) => sch.get(id)).filter((sl) => sl !== undefined);
    if (!slots.length) return null;
    const a = Math.min(...slots.map((sl) => sl.start));
    const j = sch.get(x.join)?.start;
    return [a, j !== undefined && j > a ? j : Math.max(...slots.map((sl) => sl.end))];
  };
  const together = (x: Strand, y: Strand) =>
    schedules.some((sch) => {
      const p = spanIn(x, sch);
      const q = spanIn(y, sch);
      return !!p && !!q && p[0] < q[1] && q[0] < p[1];
    });
  const first = (x: Strand) => Math.min(...(tasksOf.get(x.id) ?? []).map((id) => at.get(id) ?? Infinity));
  const order = shape.strands
    .filter((x) => !x.equipment && home(x) === x)
    .sort((p, q) => p.depth - q.depth || (at.get(p.join) ?? 0) - (at.get(q.join) ?? 0) || first(p) - first(q));
  const laneOf = new Map<number, number>();
  for (const x of order) {
    const parent = x.parent === null ? null : home(byId.get(x.parent)!);
    let l = (parent ? (laneOf.get(parent.id) ?? 0) : 0) + 1;
    while (order.some((y) => laneOf.get(y.id) === l && together(x, y))) l++;
    laneOf.set(x.id, l);
    for (const id of tasksOf.get(x.id) ?? []) lane.set(id, l);
  }
  return lane;
}

/**
 * How many steps right each row of a one-dish list sits, by its step mark's key (rows not named sit
 * on the main line): its cook tasks' step (`taskLanes`), the furthest if it holds tasks of two.
 */
export function listLanes(plan: CookPlan, s: Strip): Map<string, number> {
  const lanes = taskLanes(plan);
  const out = new Map<string, number>();
  if (lanes.size === 0) return out;
  for (const m of s.marks) {
    if (m.key === "prep") continue;
    const l = Math.max(0, ...m.tasks.map((id) => lanes.get(id) ?? 0));
    if (l > 0) out.set(m.key, l);
  }
  return out;
}

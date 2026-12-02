/**
 * Scoring for the `context` evaluation (scripts/eval-context.ts). Pure
 * functions, so the test suite can check them without a database.
 *
 * A case asks one question from one folder. The context text is scored on
 * the facts it carries, not its scaffolding: the line that echoes the
 * question, the fixed header, the "Brains:" line and the "## ..." section
 * headings are dropped, and a claim row loses its trailing [date; page; id]
 * metadata, so a pattern cannot match the question or a brain id.
 *
 *   hit     every `must` pattern appears
 *   rank    the line where the last `must` pattern first appears, counted in
 *           fact lines; also the character offset of the end of that line
 *   rr      1 / rank when hit, else 0 (mean over cases = MRR)
 *   stale   any `must_not` pattern appears
 *   live    for a case with `live_check`: the text tells the agent to check
 *           a live system (see LIVE_HINT); null for other cases
 *   used    characters of the whole context text (tokens ~ used / 4)
 */

export interface EvalCase {
  id: string;
  category: string;
  question: string;
  cwd?: string | null;
  brain?: string | null;
  must: string[];
  must_not: string[];
  page?: string | null;
  live_check?: string | null;
  gap?: string | null;
  /** Never tuned on: scored in its own row, failures not printed. */
  holdout?: boolean;
}

export interface CaseScore {
  id: string;
  category: string;
  gap: string | null;
  hit: boolean;
  /** 1-based, in fact lines (see scoredLines); null when no hit. */
  rank: number | null;
  /** Characters read up to the end of the answering line; null when no hit. */
  chars: number | null;
  rr: number;
  stale: boolean;
  live: boolean | null;
  used: number;
  brainChosen: boolean | null;
  missing: string[];
  staleMatches: string[];
}

export interface Aggregate {
  cases: number;
  hit: number;
  mrr: number;
  stale: number;
  meanUsed: number;
  meanTokens: number;
  meanCharsToAnswer: number | null;
  liveCases: number;
  live: number | null;
  brainChosen: number | null;
}

/** Wording that sends the agent to a live system rather than trusting the line. */
export const LIVE_HINT =
  /\b(check|verify|confirm|read|look)\b[^.\n]{0,40}\b(live|launchctl|ssh|docker ps|slack|the board|the log|logs?)\b|\bcheck (it )?live\b|\blive[- ]check\b/i;

/** A pattern from the set: a regular expression, or literal text when it does not compile. */
export function compile(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

/** The fact lines of a context text, in order, without scaffolding or claim metadata. */
export function scoredLines(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => !/^(# Context for:|Newest dated fact wins|Brains: |## )/.test(line))
    .map((line) => (line.startsWith('- ') ? line.replace(/ \[[^\[\]]*\]$/, '') : line))
    .filter((line) => line.trim().length > 0);
}

export function scoreCase(c: EvalCase, text: string, chosenBrains?: string[]): CaseScore {
  const lines = scoredLines(text);
  const body = lines.join('\n');
  let last = -1;
  const missing: string[] = [];
  for (const pattern of c.must) {
    const re = compile(pattern);
    const at = lines.findIndex((line) => re.test(line));
    if (at < 0) missing.push(pattern);
    else last = Math.max(last, at);
  }
  const hit = c.must.length > 0 && missing.length === 0;
  const rank = hit ? last + 1 : null;
  const chars = hit ? lines.slice(0, last + 1).reduce((sum, line) => sum + line.length + 1, 0) : null;
  const staleMatches = c.must_not.filter((pattern) => compile(pattern).test(body));
  const live = c.live_check ? lines.some((line) => LIVE_HINT.test(line)) : null;
  return {
    id: c.id,
    category: c.category,
    gap: c.gap ?? null,
    hit,
    rank,
    chars,
    rr: rank ? 1 / rank : 0,
    stale: staleMatches.length > 0,
    live,
    used: text.length,
    brainChosen: c.brain && chosenBrains ? chosenBrains.includes(c.brain) : null,
    missing,
    staleMatches,
  };
}

export function aggregate(scores: CaseScore[]): Aggregate {
  const n = scores.length;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const liveScores = scores.filter((s) => s.live !== null);
  const brainScores = scores.filter((s) => s.brainChosen !== null);
  const answered = scores.filter((s) => s.chars !== null).map((s) => s.chars!);
  const used = mean(scores.map((s) => s.used));
  return {
    cases: n,
    hit: mean(scores.map((s) => (s.hit ? 1 : 0))),
    mrr: mean(scores.map((s) => s.rr)),
    stale: mean(scores.map((s) => (s.stale ? 1 : 0))),
    meanUsed: used,
    meanTokens: used / 4,
    meanCharsToAnswer: answered.length ? mean(answered) : null,
    liveCases: liveScores.length,
    live: liveScores.length ? mean(liveScores.map((s) => (s.live ? 1 : 0))) : null,
    brainChosen: brainScores.length ? mean(brainScores.map((s) => (s.brainChosen ? 1 : 0))) : null,
  };
}

/** One aggregate per value of `key` (category, gap), in name order. */
export function groupBy(scores: CaseScore[], key: (s: CaseScore) => string): Array<[string, Aggregate]> {
  const groups = new Map<string, CaseScore[]>();
  for (const s of scores) {
    const k = key(s);
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, aggregate(v)]);
}

export interface Floor {
  tolerance?: number;
  hit: number;
  mrr: number;
  /** A ceiling: the stale rate may not rise above it. */
  stale: number;
}

/** Failures against the recorded floor; empty when the run passes. */
export function checkFloor(got: Aggregate, floor: Floor): string[] {
  const tol = floor.tolerance ?? 0;
  const out: string[] = [];
  if (got.hit + tol < floor.hit) out.push(`hit rate ${got.hit.toFixed(3)} is below the recorded ${floor.hit.toFixed(3)}`);
  if (got.mrr + tol < floor.mrr) out.push(`MRR ${got.mrr.toFixed(3)} is below the recorded ${floor.mrr.toFixed(3)}`);
  if (got.stale - tol > floor.stale) out.push(`stale rate ${got.stale.toFixed(3)} is above the recorded ${floor.stale.toFixed(3)}`);
  return out;
}

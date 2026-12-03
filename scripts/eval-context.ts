/**
 * Scores the `context` tool on a private set of real questions: does the
 * text it returns carry the right fact, how far down, does it carry a known
 * stale answer, and how much budget it spends.
 *
 * The questions name real clients, people and machines, so they live in a
 * private brain (stevmolina/brain, evals/context/questions.jsonl) and in the
 * sessions database (brain_mcp.context_eval_cases), never in this public
 * repo. This script prints aggregates only, unless --verbose.
 *
 *   doppler run -c prd -- pnpm eval:context --load questions.jsonl --owner <workos id>
 *   doppler run -c prd -- pnpm eval:context [--owner <id>] [--cases questions.jsonl]
 *        [--check eval/context-baseline.json] [--budget 6000] [--verbose] [--dump file.json]
 *
 * How it gets brain data: in process. It calls buildContext() from this
 * checkout against the same databases the live server reads (the brain
 * database for claims, GitHub for the me card and index pages, the sessions
 * database for chats), so the code under review is what gets scored. Both
 * database sessions are set read-only before the first query; only --load
 * writes, and only to brain_mcp.context_eval_cases.
 *
 * Each case is asked as its owner (the WorkOS user the cases were loaded
 * for), with the case's cwd as the folder hint. Metrics: src/context/eval.ts.
 * Chats keep growing, so level 4 can move the numbers a little between runs;
 * the floor has a tolerance for that.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { aggregate, checkFloor, groupBy, scoreCase, type Aggregate, type CaseScore, type EvalCase, type Floor } from '../src/context/eval.js';

const { values } = parseArgs({
  options: {
    load: { type: 'string' },
    owner: { type: 'string' },
    cases: { type: 'string' },
    check: { type: 'string' },
    budget: { type: 'string' },
    verbose: { type: 'boolean', default: false },
    dump: { type: 'string' },
  },
});

// Read-only against production: talk to the database directly rather than
// through Neon's transaction pooler, so a session setting holds.
if (!values.load && process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  url.hostname = url.hostname.replace('-pooler.', '.');
  process.env.DATABASE_URL = url.toString();
}

const { db, closeDb } = await import('../src/db/client.js');
const { sessionsDb, closeSessionsDb, migrateSessions, sessionsEnabled } = await import('../src/sessions/db.js');
const { buildContext } = await import('../src/context/build.js');
const { warmEmbedder } = await import('../src/sessions/embed.js');

function readOnly(pool: pg.Pool): void {
  pool.on('connect', (client) => {
    client.query('set session characteristics as transaction read only').catch(() => {});
  });
}

interface Row extends EvalCase {
  owner: string;
}

function parseJsonl(text: string): Array<EvalCase & Record<string, unknown>> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function load(file: string, owner: string): Promise<void> {
  await migrateSessions();
  const cases = parseJsonl(await readFile(file, 'utf8'));
  const client = await sessionsDb().connect();
  try {
    await client.query('begin');
    await client.query('delete from brain_mcp.context_eval_cases where owner = $1', [owner]);
    // One statement: the sessions database can be far from a laptop.
    const rows = cases.map((c) => ({
      id: c.id, category: c.category, question: c.question, cwd: c.cwd ?? null, brain: c.brain ?? null,
      must: c.must ?? [], must_not: c.must_not ?? [], page: c.page ?? null, live_check: c.live_check ?? null,
      gap: c.gap ?? null, source: (c.source as string) ?? null, note: (c.note as string) ?? null,
      holdout: c.holdout === true,
    }));
    await client.query(
      `insert into brain_mcp.context_eval_cases
         (owner, id, category, question, cwd, brain, must, must_not, page, live_check, gap, source, note, holdout)
       select $1, r.id, r.category, r.question, r.cwd, r.brain, r.must, r.must_not, r.page, r.live_check, r.gap, r.source, r.note, r.holdout
         from jsonb_to_recordset($2::jsonb) as r(id text, category text, question text, cwd text, brain text,
              must text[], must_not text[], page text, live_check text, gap text, source text, note text, holdout boolean)`,
      [owner, JSON.stringify(rows)],
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  console.log(`loaded ${cases.length} context cases for one owner`);
}

async function cases(): Promise<Row[]> {
  if (values.cases) {
    if (!values.owner) throw new Error('--cases needs --owner');
    return parseJsonl(await readFile(values.cases, 'utf8')).map((c) => ({ ...c, owner: values.owner! }));
  }
  const { rows } = await sessionsDb().query<Row>(
    `select owner, id, category, question, cwd, brain, must, must_not, page, live_check, gap, holdout
       from brain_mcp.context_eval_cases where ($1::text is null or owner = $1) order by owner, id`,
    [values.owner ?? null],
  );
  return rows;
}

function row(name: string, a: Aggregate): Record<string, string | number> {
  return {
    group: name,
    cases: a.cases,
    hit: a.hit.toFixed(3),
    MRR: a.mrr.toFixed(3),
    stale: a.stale.toFixed(3),
    'live said': a.live === null ? '-' : `${a.live.toFixed(2)} of ${a.liveCases}`,
    'brain picked': a.brainChosen === null ? '-' : a.brainChosen.toFixed(2),
    'mean chars': Math.round(a.meanUsed),
    'mean tokens': Math.round(a.meanTokens),
    'chars to answer': a.meanCharsToAnswer === null ? '-' : Math.round(a.meanCharsToAnswer),
  };
}

async function main(): Promise<void> {
  if (values.load) {
    if (!values.owner) throw new Error('--load needs --owner');
    await load(values.load, values.owner);
    return;
  }
  readOnly(db());
  if (sessionsEnabled()) readOnly(sessionsDb());

  const all = await cases();
  if (!all.length) throw new Error('no context eval cases');
  // The server loads the model at boot; score what a warm server returns.
  await warmEmbedder();
  const budget = values.budget ? Number(values.budget) : undefined;
  const scores: CaseScore[] = [];
  const texts: Record<string, string> = {};
  const timings: number[] = [];
  const degradedBy: Record<string, number> = {};
  const started = performance.now();
  for (const c of all) {
    // One retry: a dropped connection should not cost a case.
    const run = () => buildContext(c.owner, { question: c.question, cwd: c.cwd ?? undefined, budget });
    const result = await run().catch(run);
    const s = scoreCase(c, result.text, result.brains);
    scores.push(s);
    timings.push(result.ms);
    for (const d of result.degraded) degradedBy[d] = (degradedBy[d] ?? 0) + 1;
    texts[c.id] = result.text;
    if (values.verbose && c.holdout) console.log(`${c.id} [held out] (result hidden: never tune on it)`);
    else if (values.verbose) {
      const tags = [s.hit ? 'hit' : 'MISS', s.stale ? 'STALE' : '', s.live === false ? 'no-live' : '', s.brainChosen === false ? 'wrong-brain' : '']
        .filter(Boolean).join(' ');
      console.log(`${c.id} [${c.category}] ${tags} rank=${s.rank ?? '-'} chars=${s.chars ?? '-'} used=${s.used} ms=${result.ms}${result.degraded.length ? ` degraded=${result.degraded.join('+')}` : ''} brains=${result.brains.join(',')}`
        + `${s.missing.length ? ` missing=${JSON.stringify(s.missing)}` : ''}${s.staleMatches.length ? ` stale=${JSON.stringify(s.staleMatches)}` : ''}`);
    }
  }
  const seconds = (performance.now() - started) / 1000;

  const overall = aggregate(scores);
  console.log(`context eval: ${all.length} cases in ${seconds.toFixed(0)} s`);
  const sorted = [...timings].sort((a, b) => a - b);
  const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  const skips = Object.values(degradedBy).reduce((a, b) => a + b, 0);
  console.log(`time per call: p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms, max ${sorted[sorted.length - 1] ?? 0} ms`);
  console.log(`degraded calls (a step ran weaker, never silent): ${skips === 0 ? '0' : JSON.stringify(degradedBy)}`);
  console.table([row('all', overall), ...groupBy(scores, (s) => s.category).map(([k, a]) => row(k, a))]);
  const held = new Set(all.filter((c) => c.holdout).map((c) => `${c.owner}:${c.id}`));
  if (held.size) {
    const key = (i: number) => `${all[i]!.owner}:${all[i]!.id}`;
    const tuning = scores.filter((_s, i) => !held.has(key(i)));
    const heldOut = scores.filter((_s, i) => held.has(key(i)));
    console.log('tuning set vs held-out set (the held-out set is never tuned on; the two should score within 0.03):');
    console.table([row('tuning', aggregate(tuning)), row('held out', aggregate(heldOut))]);
  }
  console.table(groupBy(scores, (s) => s.gap ?? 'none').map(([k, a]) => row(`gap: ${k}`, a)));

  const timing = { p50: pct(0.5), p95: pct(0.95), max: sorted[sorted.length - 1] ?? 0, degraded: degradedBy };

  if (values.dump) {
    // Per-case detail with the context text. Local only: it holds private text.
    await writeFile(values.dump, JSON.stringify({ at: new Date().toISOString(), overall, timing, scores, texts }, null, 2));
  }

  if (values.check) {
    const file = JSON.parse(await readFile(values.check, 'utf8')) as { tolerance?: number; floor: Floor };
    const failures = checkFloor(overall, { tolerance: file.tolerance, ...file.floor });
    for (const f of failures) console.error(`check FAILED: ${f}`);
    if (failures.length) process.exitCode = 1;
    else console.log('check passed: no score below the recorded floor');
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
    await closeSessionsDb().catch(() => {});
    // Background warmers and caches must not keep the process alive.
    setTimeout(() => process.exit(), 500).unref();
  });

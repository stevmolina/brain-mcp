/**
 * Scoring for the `context` evaluation (src/context/eval.ts). Pure functions,
 * no database. Invented questions and text only.
 */
import { describe, expect, it } from 'vitest';
import { aggregate, checkFloor, compile, groupBy, scoreCase, scoredLines, type EvalCase } from '../src/context/eval.js';

const text = [
  '# Context for: Where does the orchard app run?',
  'Newest dated fact wins. If Slack, mail, a call or a file is newer than a line here, it wins; write it back to the brain.',
  'Brains: example/orchard-knowledge (chosen by alias).',
  '',
  '## Index of example/orchard-knowledge (wiki/index.md, updated 2026-11-20)',
  '# Orchard',
  'The orchard app sells apples.',
  '',
  '## Claims (2 of 2 found)',
  '- The orchard app runs on the blue server. [verified 2026-11-20; wiki/access.md:4; abc123]',
  '- Check live: ssh blue docker ps before saying it is up. [page updated 2026-11-01; wiki/ops.md:2; def456]',
].join('\n');

function c(overrides: Partial<EvalCase>): EvalCase {
  return { id: 'x1', category: 'test', question: 'Where does the orchard app run?', must: [], must_not: [], ...overrides };
}

describe('scoredLines', () => {
  it('drops the scaffolding and claim metadata', () => {
    const lines = scoredLines(text);
    expect(lines[0]).toBe('# Orchard');
    expect(lines).not.toContain('Brains: example/orchard-knowledge (chosen by alias).');
    expect(lines.some((l) => l.includes('abc123'))).toBe(false);
    expect(lines).toContain('- The orchard app runs on the blue server.');
  });
});

describe('scoreCase', () => {
  it('finds the rank of the line that answers, in fact lines', () => {
    const s = scoreCase(c({ must: ['blue server'] }), text, ['example/orchard-knowledge']);
    expect(s.hit).toBe(true);
    expect(s.rank).toBe(3);
    expect(s.rr).toBeCloseTo(1 / 3);
    expect(s.chars).toBe('# Orchard\nThe orchard app sells apples.\n- The orchard app runs on the blue server.\n'.length);
    expect(s.brainChosen).toBe(null);
  });

  it('needs every must pattern, and takes the rank of the last one', () => {
    expect(scoreCase(c({ must: ['apples', 'blue'] }), text).rank).toBe(3);
    const miss = scoreCase(c({ must: ['apples', 'green'] }), text);
    expect(miss.hit).toBe(false);
    expect(miss.rr).toBe(0);
    expect(miss.missing).toEqual(['green']);
  });

  it('cannot match the question line or a brain id', () => {
    expect(scoreCase(c({ must: ['where does the orchard'] }), text).hit).toBe(false);
    expect(scoreCase(c({ must: ['orchard-knowledge'] }), text).hit).toBe(false);
  });

  it('flags a stale answer, a live hint and the chosen brain', () => {
    const s = scoreCase(
      c({ must: ['blue'], must_not: ['sells apples'], live_check: 'ssh blue', brain: 'example/orchard-knowledge' }),
      text,
      ['example/orchard-knowledge'],
    );
    expect(s.stale).toBe(true);
    expect(s.live).toBe(true);
    expect(s.brainChosen).toBe(true);
    expect(scoreCase(c({ brain: 'example/other' }), text, ['example/orchard-knowledge']).brainChosen).toBe(false);
  });

  it('reads a pattern that does not compile as literal text', () => {
    expect(compile('a (b').test('x a (b y')).toBe(true);
  });
});

describe('aggregate and floor', () => {
  const scores = [
    scoreCase(c({ id: 'a', category: 'one', must: ['blue'] }), text),
    scoreCase(c({ id: 'b', category: 'two', must: ['green'] }), text),
  ];

  it('averages hit, MRR and budget', () => {
    const a = aggregate(scores);
    expect(a.cases).toBe(2);
    expect(a.hit).toBe(0.5);
    expect(a.mrr).toBeCloseTo(1 / 6);
    expect(a.meanUsed).toBe(text.length);
    expect(groupBy(scores, (s) => s.category).map(([k]) => k)).toEqual(['one', 'two']);
  });

  it('fails a run below the floor, within the tolerance', () => {
    const a = aggregate(scores);
    expect(checkFloor(a, { hit: 0.5, mrr: 0.1, stale: 0 })).toEqual([]);
    expect(checkFloor(a, { hit: 0.6, mrr: 0.1, stale: 0 })).toHaveLength(1);
    expect(checkFloor(a, { hit: 0.52, mrr: 0.1, stale: 0, tolerance: 0.03 })).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { fuseLists, interleave, topicSegments } from '../src/search/segments.js';

describe('topicSegments', () => {
  it('splits a long multi-topic question into its topics', () => {
    const q = "Can you see what I'm working on now? Check the Pear selling proposal, the Plum health sector proposal and Workshops in Reykjavik, and tell me where each one stands.";
    expect(topicSegments(q, {})).toEqual(['Pear selling proposal', 'Plum health sector proposal', 'Workshops Reykjavik']);
  });
  it('splits a Spanish and English mix', () => {
    const q = 'necesito la propuesta de Plum para el sector salud y también el estado del bot de ventas de Pear en Contabo';
    expect(topicSegments(q, {}).length).toBeGreaterThanOrEqual(2);
  });
  it('leaves a short question alone', () => {
    expect(topicSegments('Pear proposal status', {})).toEqual([]);
    expect(topicSegments('Which machine hosts the brain server for me today', {})).toEqual([]);
  });
  it('leaves a one-topic long question alone', () => {
    expect(topicSegments('What is the current plan for the quarterly rebate report that we send every month to the pharmacies', {})).toEqual([]);
  });
  it('does not cut names, versions or one-letter words inside a name', () => {
    const q = 'check the huevsite.io deploy and the Y Combinator application status for the v2.0 demo today';
    const segs = topicSegments(q, {});
    expect(segs.join(' | ')).toContain('huevsite.io');
    expect(segs.join(' | ')).toContain('Combinator application');
  });
  it('splits on Spanish connectors with accents', () => {
    const q = 'necesito revisar la propuesta de Plum para salud, además el estado del bot de ventas de Pear en Contabo';
    expect(topicSegments(q, {}).length).toBeGreaterThanOrEqual(2);
  });
  it('can be turned off', () => {
    const q = 'Check the Pear selling proposal, the Plum health sector proposal and Workshops in Reykjavik please';
    expect(topicSegments(q, { CONTEXT_SPLIT: 'off' })).toEqual([]);
  });
});

describe('fusing lists', () => {
  it('puts a hit found by several lists first', () => {
    expect(fuseLists([['a', 'b', 'c'], ['d', 'b']], (x) => x)[0]).toBe('b');
  });
  it('interleaves without repeats', () => {
    expect(interleave([['a', 'b'], ['c', 'a', 'd']], (x) => x)).toEqual(['a', 'c', 'b', 'd']);
  });
});

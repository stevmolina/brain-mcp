import { describe, expect, it } from 'vitest';
import { brainHint, expandQuestion, liveCheckLine } from '../src/context/hints.js';

describe('context hints', () => {
  it('maps folders to brains', () => {
    expect(brainHint('~/dev/resorsi/engagements/acme/projects/x')).toEqual({ kind: 'client', name: 'acme' });
    expect(brainHint('/Users/a/.agents')).toEqual({ kind: 'personal' });
    expect(brainHint(undefined, 'me/notes')).toEqual({ kind: 'brain', id: 'me/notes' });
    expect(brainHint()).toBeNull();
  });
  it('expands other names', () => {
    expect(expandQuestion('use Gemini here')).toContain('antigravity');
    expect(expandQuestion('plain question')).toBeNull();
  });
  it('adds a live check line only for live words', () => {
    expect(liveCheckLine('is it deployed?')).toMatch(/Check live/);
    expect(liveCheckLine('who is the owner?')).toBeNull();
  });
});

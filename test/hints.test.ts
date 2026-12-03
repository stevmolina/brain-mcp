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
  it('sends state questions to the thing itself or to the conversation', () => {
    expect(liveCheckLine('Is the sync job working?')).toMatch(/Check live: the system itself/);
    expect(liveCheckLine('Has the client confirmed the date yet?')).toMatch(/Check live: Slack, mail/);
    expect(liveCheckLine('When is the next demo?')).toMatch(/Slack, mail/);
    expect(liveCheckLine('When is the next demo, and is the sync job working?')).toMatch(/Slack, mail[^.]*; and the system itself/);
    expect(liveCheckLine('What is the name of the sync job?')).toBeNull();
  });
});

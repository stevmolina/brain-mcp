import { describe, expect, it } from 'vitest';
import { lineKey } from '../src/sessions/clean.js';
import { isAutomated, prepareChat } from '../src/sessions/search-index.js';

const TITLE = "Write a concise 3 to 6 word title summarizing the user's request below.";
const boilerplate = new Set([lineKey(TITLE)!, `a:${lineKey(TITLE)!}`]);
const base = { source: 'x', id: '1', owner: 'o', brain: null, title: 't', card: null };

describe('automated chats', () => {
  it('a short chat that starts with a line many chats share is automated', () => {
    const turns = [{ role: 'user', text: `${TITLE}\n\nCheck the Pear proposal` }, { role: 'assistant', text: 'Pear Proposal Check' }];
    expect(isAutomated({ turns }, boilerplate)).toBe(true);
    const chat = prepareChat({ ...base, turns }, boilerplate);
    expect(chat.automated).toBe(true);
    // An empty shell: no words and no passages, so no question matches it.
    expect([chat.about, chat.user, chat.agent, chat.chunks]).toEqual(['', [], [], []]);
  });
  it('a long chat with the same first line is a real chat', () => {
    const turns = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: i === 0 ? `${TITLE} then more` : `turn ${i}` }));
    expect(isAutomated({ turns }, boilerplate)).toBe(false);
  });
  it('a short chat with its own first line is a real chat', () => {
    const turns = [{ role: 'user', text: 'Where does the pear proposal stand today?' }, { role: 'assistant', text: 'It is drafted.' }];
    expect(isAutomated({ turns }, boilerplate)).toBe(false);
    expect(prepareChat({ ...base, turns }, boilerplate).user.length).toBe(1);
  });
  it('without a set of shared lines nothing is automated', () => {
    expect(isAutomated({ turns: [{ role: 'user', text: TITLE }] }, undefined)).toBe(false);
  });
});

describe('automated chats need a very common first line', () => {
  it('a line seen in a few chats (pasted, but a person wrote the chat) is not enough', () => {
    const few = new Set([lineKey(TITLE)!]);
    const turns = [{ role: 'user', text: TITLE }, { role: 'assistant', text: 'ok' }];
    expect(isAutomated({ turns }, few)).toBe(false);
  });
});

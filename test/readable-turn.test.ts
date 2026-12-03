import { describe, expect, it } from 'vitest';
import { readable } from '../src/tools/sessions.js';

describe('show_session turns', () => {
  it('drops pasted instructions in front of the message and says how much', () => {
    const pasted = 'RULE: be nice.\n'.repeat(400);
    const text = `${pasted}\n--- current message ---\nWhere does the Pear proposal stand?`;
    const out = readable(text);
    expect(out).toContain('Where does the Pear proposal stand?');
    expect(out).not.toContain('RULE: be nice.');
    expect(out).toMatch(/^\[\d+ characters of pasted instructions left out; pass raw=true/);
  });
  it('leaves a short or plain turn alone', () => {
    expect(readable('short')).toBe('short');
    const plain = 'a plain long turn with no markers. '.repeat(200);
    expect(readable(plain)).toBe(plain);
  });
});

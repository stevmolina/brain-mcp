import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

for (const [name, value] of Object.entries({
  MCP_RESOURCE_URL: 'https://brain.mcpbox.dev/mcp',
  AUTHKIT_ISSUER: 'https://navigable-desert-09-staging.authkit.app',
  WORKOS_API_KEY: 'test-placeholder',
  WORKOS_CLIENT_ID: 'test-placeholder',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY_B64: 'Y2k=',
  GITHUB_WEBHOOK_SECRET: 'test-placeholder',
})) process.env[name] ||= value;
process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5433/brain_test';
process.env.SESSIONS_DATABASE_URL = process.env.DATABASE_URL;

const { closeDb } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { sessionsDb, closeSessionsDb, migrateSessions } = await import('../src/sessions/db.js');
const { uploadSessions } = await import('../src/sessions/upload.js');
const { searchSessions } = await import('../src/sessions/store.js');

beforeAll(async () => {
  await migrate();
  await sessionsDb().query(await readFile(new URL('./fixtures/sessions-table.sql', import.meta.url), 'utf8'));
  await migrateSessions();
  await sessionsDb().query("delete from sessions where source = 'uploadtest'");
});

afterAll(async () => {
  await sessionsDb().query("delete from sessions where source = 'uploadtest'");
  await closeSessionsDb();
  await closeDb();
});

describe('chat upload', () => {
  it('takes the owner from the caller, never the payload, and caps size', async () => {
    const result = await uploadSessions('user_upload_owner', [
      { source: 'uploadtest', id: 'chat-1', title: 'Upload test chat', turns: [{ role: 'user', text: 'hello upload' }], owner: 'user_someone_else' } as never,
    ]);
    expect(result.uploaded).toBe(1);
    const mine = await searchSessions('user_upload_owner', { query: 'upload' });
    expect(mine.some((s) => s.id === 'chat-1')).toBe(true);
    const theirs = await searchSessions('user_someone_else', { query: 'upload' });
    expect(theirs.some((s) => s.id === 'chat-1')).toBe(false);
    await expect(uploadSessions('user_upload_owner', Array.from({ length: 51 }, (_, i) => ({ source: 'uploadtest', id: `c${i}`, turns: [{ role: 'user', text: 'x' }] })))).rejects.toThrow(/50/);
    await expect(uploadSessions('user_upload_owner', [{ source: 'uploadtest', id: 'big', turns: [{ role: 'user', text: 'x'.repeat(300_000) }] }])).rejects.toThrow(/byte limit/);
    await expect(uploadSessions('user_intruder', [{ source: 'uploadtest', id: 'chat-1', turns: [{ role: 'user', text: 'steal' }] }])).rejects.toThrow(/another account/);
    // Finding 5: field length caps on upload.
    await expect(uploadSessions('user_upload_owner', [{ source: 'uploadtest', id: 'long-title', title: 'x'.repeat(501), turns: [{ role: 'user', text: 'hi' }] }])).rejects.toThrow(/too long/);
    await expect(uploadSessions('user_upload_owner', [{ source: 'uploadtest', id: 'long-role', turns: [{ role: 'r'.repeat(33), text: 'hi' }] }])).rejects.toThrow(/too long/);
  });
});

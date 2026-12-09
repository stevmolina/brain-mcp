/**
 * Audit round 2 (hosted/5-audit-round-2). Each case fails on hosted/4-audit-fixes.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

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
process.env.HOSTED_BRAINS_ENABLED = 'true';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'round2-test-'));
process.env.HOSTED_BRAINS_DIR = tmp;

const profiles: Record<string, { id: string; verifiedEmail: string | null; name: string }> = {
  user_r2owner: { id: 'user_r2owner', verifiedEmail: 'owner@r2.example.com', name: 'Owner' },
  user_r2editor: { id: 'user_r2editor', verifiedEmail: 'editor@r2.example.com', name: 'Editor' },
};
vi.mock('../src/auth/identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/identity.js')>();
  return { ...actual, workosProfile: async (id: string) => profiles[id] ?? null, verifiedEmailOf: async (id: string) => profiles[id]?.verifiedEmail ?? null };
});

const { brainPrefix, validatePath } = await import('../src/files/paths.js');
const { parseRepoSlug } = await import('../src/brains/register.js');
const { assertWritablePage } = await import('../src/github/write.js');
const { appendClaim, renderClaim, renderMarker } = await import('../src/tools/edits.js');
const { isSensitiveRestPath, sensitiveMcpTools, checkRate, clearRateLimits } = await import('../src/limits/rate.js');
const { requireRealSignIn } = await import('../src/tools/tokens.js');
const { isDelegated } = await import('../src/auth/workos.js');
const { createBrainForCaller } = await import('../src/tools/hosted.js');
const { registerBrainForCaller } = await import('../src/tools/brains.js');
const { storedSessionBytes } = await import('../src/sessions/upload.js');
const { closeDb, db } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { sessionsDb, closeSessionsDb, migrateSessions } = await import('../src/sessions/db.js');
const { createHostedBrain } = await import('../src/hosted/create.js');
const { inviteMember } = await import('../src/hosted/members.js');
const { accessibleBrains, requireBrain, requireBrainWriter } = await import('../src/auth/access.js');
const { createAccessToken } = await import('../src/auth/tokens.js');
const { uploadSessions } = await import('../src/sessions/upload.js');
const { backupHostedToDir, restoreHostedFromDir } = await import('../src/hosted/backup.js');
const { hostedRepoExists } = await import('../src/hosted/store.js');

const BRAIN = 'hosted/r2-notes';
const fakeGithub = { id: 'acme/notes', profile: {} } as never;
const fakeHosted = { id: 'hosted/r2-notes', kind: 'hosted', profile: {} } as never;

describe('A: delegated Pokebots tokens are not a real sign-in', () => {
  it('requireRealSignIn uses its auth argument', () => {
    expect(isDelegated({ extra: { delegated: true } } as never)).toBe(true);
    expect(() => requireRealSignIn('user_r2owner', { extra: { delegated: true, workosUserId: 'user_r2owner' } })).toThrow(/signed in/);
    expect(() => requireRealSignIn('user_r2owner', { extra: { viaToken: true } })).toThrow(/signed in/);
    expect(() => requireRealSignIn('user_r2owner', { extra: {} })).not.toThrow();
  });
  it('delegated auth cannot create_brain or register_brain', async () => {
    const auth = { extra: { delegated: true, workosUserId: 'user_r2owner' } };
    await expect(createBrainForCaller('user_r2owner', 'r2-nope', undefined, auth)).rejects.toThrow(/signed in/);
    await expect(registerBrainForCaller('user_r2owner', 'acme/notes', auth)).rejects.toThrow(/signed in/);
  });
});

describe('B: rate limits cannot be skipped', () => {
  it('matches sensitive REST paths case-insensitively', () => {
    expect(isSensitiveRestPath('POST', '/Tokens')).toBe(true);
    expect(isSensitiveRestPath('POST', '/Sessions/Upload')).toBe(true);
    expect(isSensitiveRestPath('POST', '/BRAINS/HOSTED/INVITE')).toBe(true);
    expect(isSensitiveRestPath('GET', '/Tokens')).toBe(false);
  });
  it('finds sensitive tools inside a JSON-RPC batch', () => {
    expect(sensitiveMcpTools([{ params: { name: 'search' } }, { params: { name: 'create_brain' } }])).toEqual(['create_brain']);
    expect(sensitiveMcpTools({ params: { name: 'invite_member' } })).toEqual(['invite_member']);
    expect(sensitiveMcpTools([{ params: { name: 'search' } }])).toEqual([]);
  });
  it('general limiter exists for mcp and web keys', () => {
    clearRateLimits();
    process.env.RATE_LIMIT_PER_MINUTE = '2';
    try {
      expect(checkRate('mcp:user_r2owner').ok).toBe(true);
      expect(checkRate('mcp:user_r2owner').ok).toBe(true);
      expect(checkRate('mcp:user_r2owner').ok).toBe(false);
    } finally { delete process.env.RATE_LIMIT_PER_MINUTE; clearRateLimits(); }
  });
});

describe('C: GitHub brain regressions', () => {
  it('allows underscore file paths and repo names, still refuses backup owner', () => {
    expect(validatePath('_index.md')).toBe('_index.md');
    expect(validatePath('_templates/x.md')).toBe('_templates/x.md');
    expect(brainPrefix('acme/_notes')).toBe('acme/_notes/');
    expect(() => brainPrefix('_backups/2026-01-01')).toThrow();
    expect(parseRepoSlug('acme/_notes')).toEqual({ owner: 'acme', repo: '_notes' });
    expect(() => parseRepoSlug('_acme/notes')).toThrow();
    expect(() => parseRepoSlug('_backups/2026-01-01')).toThrow();
  });
  it('keeps # in headings and is byte-identical to main for ordinary inputs', () => {
    const out = appendClaim('', 'C# notes', 'Fact holds.', {});
    expect(out).toBe('## C# notes\n\n- Fact holds.\n');
    const page = appendClaim('# T\n\n## Claims\n\n', 'Claims', 'Ordinary fact.', { authority: 'live', verifiedAt: '2026-01-01' });
    expect(page).toBe('# T\n\n## Claims\n\n- Ordinary fact.\n  <!-- authority: live | verified_at: 2026-01-01 -->\n\n');
  });
  it('refuses .MD on GitHub brains, keeps it only for hosted', () => {
    expect(() => assertWritablePage(fakeGithub, 'wiki/x.MD')).toThrow();
    expect(assertWritablePage(fakeGithub, 'wiki/x.md')).toBe('wiki/x.md');
    expect(assertWritablePage(fakeHosted, 'wiki/x.MD')).toBe('wiki/x.MD');
  });
});

describe('G: claim markers', () => {
  it('sanitizes --> in every marker value', () => {
    const out = renderClaim('Fact.', { authority: 'live --> evil', supersedes: 'abc --> x', verifiedAt: '2026-01-01 --> y' });
    expect(out.match(/-->/g)).toHaveLength(1);
    expect(renderMarker({ authority: 'a --> b' })).toBe('<!-- authority: a   b -->');
  });
});

describe('H: stored size helper', () => {
  it('counts body plus turns jsonb', () => {
    const turns = JSON.stringify([{ role: 'user', text: 'hello' }]);
    expect(storedSessionBytes('hello', turns)).toBe(Buffer.byteLength('hello') + Buffer.byteLength(turns));
    expect(storedSessionBytes('hello', turns)).toBeGreaterThan(Buffer.byteLength('hello'));
  });
});

describe('D E F H I with a real hosted brain', () => {
  beforeAll(async () => {
    await migrate();
    await sessionsDb().query(await readFile(new URL('./fixtures/sessions-table.sql', import.meta.url), 'utf8'));
    await migrateSessions();
    await sessionsDb().query("delete from brain_mcp.access_tokens where workos_user_id in ('user_r2owner','user_r2editor')");
    await sessionsDb().query("delete from sessions where source = 'r2test'");
    await db().query('delete from brains where id = $1', [BRAIN]);
    await createHostedBrain('user_r2owner', 'r2-notes', 'R2 Notes');
    await inviteMember(BRAIN, 'user_r2owner', 'editor@r2.example.com', 'editor');
    await requireBrain('user_r2editor', BRAIN);
  });
  afterAll(async () => {
    await db().query('delete from brains where id = $1', [BRAIN]).catch(() => undefined);
    await sessionsDb().query("delete from sessions where source = 'r2test'").catch(() => undefined);
    await closeSessionsDb(); await closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('D and I: scoped token lists its membership brain but cannot write files', async () => {
    const made = await createAccessToken({ workosUserId: 'user_r2editor', name: 'r2-scoped', brains: [BRAIN] });
    const principal = `pat:${made.id}`;
    expect((await accessibleBrains(principal)).map((b) => b.id)).toContain(BRAIN);
    await expect(requireBrainWriter(principal, BRAIN)).rejects.toThrow(/scoped token cannot write/);
    // Same token outside its allow list gains nothing.
    const other = await createAccessToken({ workosUserId: 'user_r2editor', name: 'r2-scoped-other', brains: ['hosted/other'] });
    expect((await accessibleBrains(`pat:${other.id}`)).map((b) => b.id)).not.toContain(BRAIN);
  });

  it('H: quota counts turns jsonb and a batch is all-or-nothing', async () => {
    const prev = process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER;
    process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER = '40';
    try {
      await expect(uploadSessions('user_r2editor', [{ source: 'r2test', id: 'q1', turns: [{ role: 'user', text: 'hello world' }] }])).rejects.toThrow(/quota/);
    } finally { if (prev === undefined) delete process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER; else process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER = prev; }
    await expect(uploadSessions('user_r2editor', [
      { source: 'r2test', id: 'good-1', turns: [{ role: 'user', text: 'hi' }] },
      { source: 'r2test', id: 'bad-1', title: 'x'.repeat(501), turns: [{ role: 'user', text: 'hi' }] },
    ])).rejects.toThrow(/too long/);
    const { rows } = await sessionsDb().query("select count(*) as n from sessions where source='r2test' and id='good-1'");
    expect(Number(rows[0].n)).toBe(0);
    // Token cap is atomic inside createAccessToken.
    await expect(createAccessToken({ workosUserId: 'user_r2editor', name: 'r2-cap', maxTokens: 1 })).rejects.toThrow(/limit/);
  });

  it('F: restore fails loudly when a bare repo already exists', async () => {
    const backupDir = path.join(tmp, 'r2-backup');
    await backupHostedToDir(backupDir);
    await sessionsDb().query("delete from brain_mcp.access_tokens where workos_user_id in ('user_r2owner','user_r2editor')");
    await db().query('delete from brains where id = $1', [BRAIN]);
    expect(hostedRepoExists('r2-notes')).toBe(true);
    await expect(restoreHostedFromDir(backupDir)).rejects.toThrow(/already exists/);
    await db().query('delete from brains where id = $1', [BRAIN]);
    fs.rmSync(path.join(tmp, 'r2-notes.git'), { recursive: true, force: true });
    // Recreate for the E test below by restoring cleanly.
    const restored = await restoreHostedFromDir(backupDir);
    expect(restored.brains).toBeGreaterThanOrEqual(1);
  });

  it('F: restore never writes into a live tokens table, even when forced', async () => {
    const dir2 = path.join(tmp, 'r2-backup2');
    fs.mkdirSync(path.join(dir2, 'bundles'), { recursive: true });
    fs.writeFileSync(path.join(dir2, 'membership.json'), JSON.stringify({ manifest: { created_at: new Date().toISOString(), brains: [], members: [], invites: [], access_tokens: [{ id: 'tok_r2backup', token_hash: 'abc', workos_user_id: 'user_r2owner', name: 'r2-backup-tok', brains: null, created_at: new Date().toISOString() }] }, brains: [] }));
    const live = await createAccessToken({ workosUserId: 'user_r2owner', name: 'r2-live' });
    await db().query('delete from brains where id = $1', [BRAIN]);
    for (const opts of [{}, { forceEmptyTarget: true }]) {
      const result = await restoreHostedFromDir(dir2, opts);
      expect(result.tokens).toBe(0);
    }
    const { rows } = await sessionsDb().query("select id from brain_mcp.access_tokens where id in ('tok_r2backup', $1)", [live.id]);
    expect(rows.map((r: { id: string }) => r.id)).toEqual([live.id]);
  });

  it('final: a GitHub brain still accepts a leading slash; a hosted brain refuses it', async () => {
    const { assertWritablePage } = await import('../src/github/write.js');
    const github = { id: 'acme/notes', kind: 'github', profile: {} } as never;
    const hosted = { id: 'hosted/notes', kind: 'hosted', profile: {} } as never;
    expect(assertWritablePage(github, '/wiki/a.md')).toBe('wiki/a.md');
    expect(() => assertWritablePage(hosted, '/wiki/a.md')).toThrow();
  });

  it('final: repeating one chat id in a batch cannot get past the quota', async () => {
    const prev = process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER;
    process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER = '3000';
    try {
      const big = { source: 'r2dup', id: 'same', turns: [{ role: 'user', text: 'x'.repeat(900) }] };
      await expect(uploadSessions('user_r2dupowner', [big, big, big, big, big])).resolves.toMatchObject({ uploaded: 1 });
    } finally {
      if (prev === undefined) delete process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER; else process.env.CHAT_STORAGE_MAX_BYTES_PER_OWNER = prev;
      await sessionsDb().query("delete from sessions where owner = 'user_r2dupowner'");
    }
  });

  it('E: concurrent creates at the limit leave exactly one brain', async () => {
    const prev = process.env.HOSTED_MAX_BRAINS_PER_USER;
    process.env.HOSTED_MAX_BRAINS_PER_USER = '1';
    try {
      const owner = 'user_r2editor';
      await db().query("delete from brains where owner_workos_user_id = $1 and kind='hosted'", [owner]);
      const results = await Promise.allSettled([
        createHostedBrain(owner, 'r2-race-a', 'Race A'),
        createHostedBrain(owner, 'r2-race-b', 'Race B'),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const { rows } = await db().query("select count(*) as n from brains where owner_workos_user_id = $1 and kind='hosted'", [owner]);
      expect(Number(rows[0].n)).toBe(1);
      await db().query("delete from brains where owner_workos_user_id = $1 and kind='hosted'", [owner]);
      fs.rmSync(path.join(tmp, 'r2-race-a.git'), { recursive: true, force: true });
      fs.rmSync(path.join(tmp, 'r2-race-b.git'), { recursive: true, force: true });
    } finally { if (prev === undefined) delete process.env.HOSTED_MAX_BRAINS_PER_USER; else process.env.HOSTED_MAX_BRAINS_PER_USER = prev; }
  });
});

/**
 * Audit fixes (hosted/4-audit-fixes). Each case names the finding it covers.
 * Pure cases need no database; the hosted write tricks use a real hosted brain.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
process.env.HOSTED_BRAINS_DIR = tmp;

const profiles: Record<string, { id: string; verifiedEmail: string | null; name: string }> = {
  user_audit_owner: { id: 'user_audit_owner', verifiedEmail: 'owner@a.example.com', name: 'Owner' },
  user_audit_editor: { id: 'user_audit_editor', verifiedEmail: 'editor@a.example.com', name: 'Editor' },
  user_audit_viewer: { id: 'user_audit_viewer', verifiedEmail: 'viewer@a.example.com', name: 'Viewer' },
};
vi.mock('../src/auth/identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/identity.js')>();
  return { ...actual, workosProfile: async (id: string) => profiles[id] ?? null, verifiedEmailOf: async (id: string) => profiles[id]?.verifiedEmail ?? null };
});

const { brainPrefix, validatePath, FileRefused } = await import('../src/files/paths.js');
const { parseRepoSlug } = await import('../src/brains/register.js');
const { parseCountObjects } = await import('../src/hosted/store.js');
const { assertWritablePage } = await import('../src/github/write.js');
const { appendClaim, renderClaim } = await import('../src/tools/edits.js');
const { viaToken } = await import('../src/auth/workos.js');
const { checkSensitiveRate, clearSensitiveRateLimits } = await import('../src/limits/rate.js');
const { BACKUP_PREFIX, backupBucket } = await import('../src/config.js');
const { closeDb, db } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { createHostedBrain } = await import('../src/hosted/create.js');
const { inviteMember } = await import('../src/hosted/members.js');
const { landEdit } = await import('../src/tools/write.js');
const { requireBrain } = await import('../src/auth/access.js');
const { createBrainForCaller } = await import('../src/tools/hosted.js');
const { removeBrainsForInstallation } = await import('../src/brains/offboard.js');
const { ToolRefusal } = await import('../src/tools/shared.js');

const BRAIN = 'hosted/audit-notes';
const fakeBrain = { profile: {} } as never;

describe('finding 1: backups can never be a brain id', () => {
  it('uses a reserved prefix and refuses underscore ids everywhere', () => {
    expect(BACKUP_PREFIX).toBe('_backups/');
    expect(() => brainPrefix('_backups/2026-01-01')).toThrow(FileRefused);
    expect(() => brainPrefix('_foo/bar')).toThrow(FileRefused);
    // Round 2: a file path may start with _; the backup prefix stays safe
    // because a brain id owner may not, so no key can start with _backups/.
    expect(validatePath('_templates/x.md')).toBe('_templates/x.md');
    expect(() => parseRepoSlug('_backups/2026-01-01')).toThrow(ToolRefusal);
    expect(backupBucket({ R2_BUCKET: 'main', R2_BACKUP_BUCKET: 'backups' } as never)).toBe('backups');
    expect(backupBucket({ R2_BUCKET: 'main' } as never)).toBe('main');
  });
});

describe('finding 2: writable page checks', () => {
  it.each(['./sources/x.md', 'Sources/x.md', 'SOURCES/x.md', './Sources/x.md', '.git/config', '.GIT/hooks/x.md', 'wiki/x.txt', '../x.md', './x.txt', 'wiki//x.md'])('refuses %s', (page) => {
    expect(() => assertWritablePage(fakeBrain, page)).toThrow();
  });
  it('normalises ./ and accepts a plain markdown page', () => {
    expect(assertWritablePage(fakeBrain, './wiki/index.md')).toBe('wiki/index.md');
    expect(assertWritablePage(fakeBrain, 'wiki/index.md')).toBe('wiki/index.md');
  });
  it('strips CR and LF from heading and claim values', () => {
    const out = appendClaim('# T\n\n## Claims\n', 'Claims\n## Injected', 'Fact.\n- Injected claim.', { authority: 'live\nx' });
    // Round 2: # stays in a heading, but a newline cannot start a new heading.
    expect(out.split('\n').some((l) => l === '## Injected')).toBe(false);
    expect(out).not.toMatch(/\n- Injected claim/);
    expect(renderClaim('One.\nTwo.', {})).not.toContain('\nTwo');
  });
});

describe('finding 3 and 7: token-authenticated calls', () => {
  it('marks token auth and refuses create_brain for it', async () => {
    expect(viaToken({ extra: { viaToken: true } } as never)).toBe(true);
    expect(viaToken({ extra: {} } as never)).toBe(false);
    await expect(createBrainForCaller('user_audit_owner', 'nope-brain', undefined, { extra: { viaToken: true, workosUserId: 'user_audit_owner' } })).rejects.toThrow(/signed in/);
  });
  it('sensitive rate limit is separate', () => {
    clearSensitiveRateLimits();
    process.env.RATE_LIMIT_SENSITIVE_PER_MINUTE = '2';
    try {
      expect(checkSensitiveRate('audit-key').ok).toBe(true);
      expect(checkSensitiveRate('audit-key').ok).toBe(true);
      expect(checkSensitiveRate('audit-key').ok).toBe(false);
    } finally { delete process.env.RATE_LIMIT_SENSITIVE_PER_MINUTE; clearSensitiveRateLimits(); }
  });
});

describe('finding 6: storage sums loose and packed objects', () => {
  it('sums size, size-pack and garbage', () => {
    expect(parseCountObjects('count: 1\nsize: 10\nsize-pack: 20\ngarbage: 1\nsize-garbage: 5\n')).toBe(35 * 1024);
  });
});

describe('finding 2 and 9 with a real hosted brain', () => {
  beforeAll(async () => {
    await migrate();
    await db().query('delete from brains where id = $1', [BRAIN]);
    await createHostedBrain('user_audit_owner', 'audit-notes', 'Audit Notes');
    await inviteMember(BRAIN, 'user_audit_owner', 'editor@a.example.com', 'editor');
    await inviteMember(BRAIN, 'user_audit_owner', 'viewer@a.example.com', 'viewer');
    await requireBrain('user_audit_editor', BRAIN);
  });
  afterAll(async () => {
    await db().query('delete from brains where id = $1', [BRAIN]);
    await closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('refuses every hosted write trick', async () => {
    const brain = await requireBrain('user_audit_editor', BRAIN);
    for (const page of ['./sources/x.md', 'Sources/x.md', '.git/config.md', 'wiki/x.txt', './.git/config.md']) {
      await expect(landEdit(brain, { page, branchPrefix: 'x', title: 'x', body: 'x', commitMessage: 'x', apply: (c) => c + 'x' }, { workosUserId: 'user_audit_editor' })).rejects.toThrow();
    }
    // A normalised ./ markdown page still writes.
    const ok = await landEdit(brain, { page: './wiki/index.md', branchPrefix: 'x', title: 'x', body: 'x', commitMessage: 'brain: audit fact', apply: (c) => appendClaim(c, 'Claims', 'Audit fact holds.', {}) }, { workosUserId: 'user_audit_editor' });
    expect(ok.mode).toBe('commit');
  });

  it('webhook offboard never removes a hosted row', async () => {
    await db().query("update brains set installation_id = '999999' where id = $1", [BRAIN]);
    const removed = await removeBrainsForInstallation('999999');
    expect(removed).not.toContain(BRAIN);
    expect((await requireBrain('user_audit_owner', BRAIN)).id).toBe(BRAIN);
  });
});

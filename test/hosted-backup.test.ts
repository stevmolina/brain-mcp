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
process.env.HOSTED_BRAINS_ENABLED = 'true';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-backup-'));
process.env.HOSTED_BRAINS_DIR = root;
process.env.RATE_LIMIT_PER_MINUTE = '3';

const profiles: Record<string, { id: string; verifiedEmail: string | null; name: string }> = {
  user_backup_owner: { id: 'user_backup_owner', verifiedEmail: 'owner@b.example.com', name: 'Owner' },
  user_backup_viewer: { id: 'user_backup_viewer', verifiedEmail: 'viewer@b.example.com', name: 'Viewer' },
};
vi.mock('../src/auth/identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/identity.js')>();
  return { ...actual, workosProfile: async (id: string) => profiles[id] ?? null, verifiedEmailOf: async (id: string) => profiles[id]?.verifiedEmail ?? null };
});

const { closeDb, db } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { createHostedBrain } = await import('../src/hosted/create.js');
const { inviteMember } = await import('../src/hosted/members.js');
const { backupHostedToDir, restoreHostedFromDir } = await import('../src/hosted/backup.js');
const { requireBrain } = await import('../src/auth/access.js');
const { readHostedPage } = await import('../src/hosted/store.js');
const { checkRate, clearRateLimits } = await import('../src/limits/rate.js');

const BRAIN = 'hosted/backup-notes';

beforeAll(async () => { await migrate(); await db().query('delete from brains where id = $1', [BRAIN]); });
afterAll(async () => { await db().query('delete from brains where id = $1', [BRAIN]); await closeDb(); fs.rmSync(root, { recursive: true, force: true }); });

describe('hosted backup and restore', () => {
  it('restores the repo and the member list after both are deleted', async () => {
    await createHostedBrain('user_backup_owner', 'backup-notes', 'Backup Notes');
    await inviteMember(BRAIN, 'user_backup_owner', 'viewer@b.example.com', 'viewer');
    await requireBrain('user_backup_viewer', BRAIN);
    const backupDir = path.join(root, 'backup');
    const manifest = await backupHostedToDir(backupDir);
    expect(manifest.brains).toHaveLength(1);
    expect(manifest.members.length).toBeGreaterThanOrEqual(2);

    // Disaster: repo and rows gone.
    fs.rmSync(path.join(root, 'backup-notes.git'), { recursive: true, force: true });
    await db().query('delete from brains where id = $1', [BRAIN]);
    await expect(requireBrain('user_backup_viewer', BRAIN)).rejects.toThrow();

    const restored = await restoreHostedFromDir(backupDir);
    expect(restored.brains).toBe(1);
    expect((await requireBrain('user_backup_viewer', BRAIN)).id).toBe(BRAIN);
    const page = await readHostedPage('backup-notes', 'wiki/index.md');
    expect(page.content).toContain('Backup Notes');
    // Finding 8: the index is rebuilt, not left with a restored commit and no rows.
    const { rows: claims } = await db().query('select count(*) as n from pages where brain_id = $1', [BRAIN]);
    expect(Number(claims[0].n)).toBeGreaterThan(0);
    const { rows: brainRows } = await db().query('select last_indexed_commit from brains where id = $1', [BRAIN]);
    expect(brainRows[0].last_indexed_commit).toBeTruthy();
    // Finding 8: restoring over a live brain is refused.
    await expect(restoreHostedFromDir(backupDir)).rejects.toThrow(/empty database/);
  });

  it('rate limits after the configured count', () => {
    clearRateLimits();
    expect(checkRate('test-key').ok).toBe(true);
    expect(checkRate('test-key').ok).toBe(true);
    expect(checkRate('test-key').ok).toBe(true);
    expect(checkRate('test-key').ok).toBe(false);
    expect(checkRate('other-key').ok).toBe(true);
  });
});

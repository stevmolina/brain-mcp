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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-test-'));
process.env.HOSTED_BRAINS_DIR = tmp;

// Stub WorkOS profile: two users with verified emails, one unverified.
const profiles: Record<string, { id: string; verifiedEmail: string | null; name: string }> = {
  user_hosted_owner: { id: 'user_hosted_owner', verifiedEmail: 'owner@example.com', name: 'Owner' },
  user_hosted_editor: { id: 'user_hosted_editor', verifiedEmail: 'editor@example.com', name: 'Editor' },
  user_hosted_viewer: { id: 'user_hosted_viewer', verifiedEmail: 'viewer@example.com', name: 'Viewer' },
  user_hosted_outsider: { id: 'user_hosted_outsider', verifiedEmail: 'outsider@example.com', name: 'Outsider' },
  user_hosted_unverified: { id: 'user_hosted_unverified', verifiedEmail: null, name: 'Unverified' },
};
vi.mock('../src/auth/identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/identity.js')>();
  return { ...actual, workosProfile: async (id: string) => profiles[id] ?? null, verifiedEmailOf: async (id: string) => profiles[id]?.verifiedEmail ?? null };
});

const { closeDb, db } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { createHostedBrain } = await import('../src/hosted/create.js');
const { inviteMember, removeMember } = await import('../src/hosted/members.js');
const { requireBrain, requireBrainWriter, accessibleBrains, Forbidden } = await import('../src/auth/access.js');
const { landEdit } = await import('../src/tools/write.js');
const { registerBrain } = await import('../src/brains/register.js');

const BRAIN = 'hosted/test-notes';
const GH = 'hosted-test-gh/alpha';

beforeAll(async () => {
  await migrate();
  await db().query("delete from brains where id = $1 or id = $2", [BRAIN, GH]);
  await db().query(`insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch) values ($1,'user_hosted_owner','gh','hosted-test-gh','alpha','main')`, [GH]);
});

afterAll(async () => {
  await db().query("delete from brains where id = $1 or id = $2", [BRAIN, GH]);
  await closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('hosted brains', () => {
  it('creates, invites, reads, writes by role, and removal is immediate', async () => {
    const created = await createHostedBrain('user_hosted_owner', 'test-notes', 'Test Notes');
    expect(created.brain.id).toBe(BRAIN);
    expect(created.pages).toBeGreaterThan(0);

    await inviteMember(BRAIN, 'user_hosted_owner', 'viewer@example.com', 'viewer');
    await inviteMember(BRAIN, 'user_hosted_owner', 'editor@example.com', 'editor');
    await inviteMember(BRAIN, 'user_hosted_owner', 'ghost@example.com', 'viewer');

    // viewer via verified invite can read, cannot write
    expect((await requireBrain('user_hosted_viewer', BRAIN)).id).toBe(BRAIN);
    await expect(requireBrainWriter('user_hosted_viewer', BRAIN)).rejects.toBeInstanceOf(Forbidden);
    await expect(landEdit(await requireBrain('user_hosted_viewer', BRAIN), { page: 'wiki/index.md', branchPrefix: 'x', title: 'x', body: 'x', commitMessage: 'x', apply: (c) => c + '\n- Viewer fact.\n' }, { workosUserId: 'user_hosted_viewer' })).rejects.toThrow(/viewer cannot write/);

    // editor can write directly
    const brain = await requireBrain('user_hosted_editor', BRAIN);
    const result = await landEdit(brain, { page: 'wiki/index.md', branchPrefix: 'x', title: 'x', body: 'x', commitMessage: 'brain: editor fact', apply: (c) => c + '\n- Editor fact lives in Lisbon.\n' }, { workosUserId: 'user_hosted_editor' });
    expect(result.mode).toBe('commit');
    const { rows } = await db().query("select text from claims where brain_id = $1 and text ilike '%Lisbon%'", [BRAIN]);
    expect(rows).toHaveLength(1);

    // outsider and unverified get nothing; hosted user cannot see GitHub brain
    await expect(requireBrain('user_hosted_outsider', BRAIN)).rejects.toBeInstanceOf(Forbidden);
    await expect(requireBrain('user_hosted_unverified', BRAIN)).rejects.toBeInstanceOf(Forbidden);
    await expect(requireBrain('user_hosted_viewer', GH)).rejects.toBeInstanceOf(Forbidden);
    const list = await accessibleBrains('user_hosted_viewer');
    expect(list.map((b: { id: string }) => b.id)).toContain(BRAIN);
    expect(list.map((b: { id: string }) => b.id)).not.toContain(GH);

    // sources/ is never written
    await expect(landEdit(brain, { page: 'sources/evil.md', branchPrefix: 'x', title: 'x', body: 'x', commitMessage: 'x', apply: (c) => c + 'x' }, { workosUserId: 'user_hosted_editor' })).rejects.toThrow(/never written/);

    // removal takes effect at once
    const { rows: members } = await db().query("select user_id from brain_members where brain_id = $1 and email = 'viewer@example.com'", [BRAIN]);
    await removeMember(BRAIN, members[0].user_id);
    await expect(requireBrain('user_hosted_viewer', BRAIN)).rejects.toBeInstanceOf(Forbidden);
  });

  it('refuses the hosted prefix in register_brain and bad slugs', async () => {
    await expect(registerBrain({ workosUserId: 'user_hosted_owner', githubLogin: 'owner' }, 'hosted/evil')).rejects.toThrow(/reserved/);
    await expect(createHostedBrain('user_hosted_owner', '../evil')).rejects.toThrow(/Brain name/);
    await expect(createHostedBrain('user_hosted_owner', 'a/b')).rejects.toThrow(/Brain name/);
  });

  it('is invisible when the switch is off', async () => {
    const prev = process.env.HOSTED_BRAINS_ENABLED;
    process.env.HOSTED_BRAINS_ENABLED = 'false';
    try { await expect(requireBrain('user_hosted_owner', BRAIN)).rejects.toBeInstanceOf(Forbidden); }
    finally { process.env.HOSTED_BRAINS_ENABLED = prev; }
  });
});

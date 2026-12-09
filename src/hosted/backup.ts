/**
 * Hosted backup and restore. A backup is one folder (or the same keys in R2):
 * one git bundle per hosted brain plus membership.json with members,
 * invites and, when the sessions database is reachable, access token rows
 * (hashes only, the tokens themselves are never stored anywhere).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { db } from '../db/client.js';
import { loadHostedConfig } from '../config.js';
import { ToolRefusal } from '../tools/shared.js';

const run = promisify(execFile);

export interface BackupManifest { created_at: string; brains: Array<{ id: string; slug: string; bundle: string }>; members: unknown[]; invites: unknown[]; access_tokens: unknown[] }

function bundlesDir(dir: string): string { return path.join(dir, 'bundles'); }

export async function backupHostedToDir(dir: string): Promise<BackupManifest> {
  const config = loadHostedConfig();
  if (!config) throw new ToolRefusal('Hosted brains are not enabled on this server.');
  await mkdir(bundlesDir(dir), { recursive: true });
  const { rows: brains } = await db().query<{ id: string; hosted_slug: string }>("select id, hosted_slug from brains where kind = 'hosted' order by id");
  const manifest: BackupManifest = { created_at: new Date().toISOString(), brains: [], members: [], invites: [], access_tokens: [] };
  for (const brain of brains) {
    const bare = path.join(config.dir, `${brain.hosted_slug}.git`);
    if (!existsSync(bare)) continue;
    const bundle = `${brain.hosted_slug}.bundle`;
    await run('git', ['--git-dir', bare, 'bundle', 'create', path.join(bundlesDir(dir), bundle), '--all'], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() } });
    manifest.brains.push({ id: brain.id, slug: brain.hosted_slug, bundle });
  }
  manifest.members = (await db().query('select * from brain_members order by brain_id, user_id')).rows;
  manifest.invites = (await db().query('select * from brain_invites order by brain_id, email')).rows;
  try {
    const { sessionsDb, sessionsEnabled } = await import('../sessions/db.js');
    if (sessionsEnabled()) manifest.access_tokens = (await sessionsDb().query('select id, workos_user_id, name, brains, created_at from brain_mcp.access_tokens order by id')).rows;
  } catch { /* tokens are a bonus; membership is the requirement */ }
  // Brain rows themselves (kind, owner, slug) are needed to restore.
  const brainRows = (await db().query("select * from brains where kind = 'hosted' order by id")).rows;
  await writeFile(path.join(dir, 'membership.json'), JSON.stringify({ manifest, brains: brainRows }, null, 2), 'utf8');
  return manifest;
}

export async function restoreHostedFromDir(dir: string): Promise<{ brains: number; members: number }> {
  const config = loadHostedConfig();
  if (!config) throw new ToolRefusal('Hosted brains are not enabled on this server.');
  const raw = JSON.parse(await readFile(path.join(dir, 'membership.json'), 'utf8')) as { manifest: BackupManifest; brains: Array<Record<string, unknown>> };
  await mkdir(config.dir, { recursive: true });
  let members = 0;
  for (const brain of raw.brains) {
    await db().query(
      `insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch, installation_id, kind, hosted_slug, profile, last_indexed_commit)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (id) do update set kind = excluded.kind, hosted_slug = excluded.hosted_slug`,
      [brain.id, brain.owner_workos_user_id, brain.owner_github_login, brain.repo_owner, brain.repo_name, brain.default_branch, brain.installation_id, brain.kind, brain.hosted_slug, brain.profile, brain.last_indexed_commit],
    );
    const entry = raw.manifest.brains.find((b) => b.id === brain.id);
    if (entry) {
      const bare = path.join(config.dir, `${entry.slug}.git`);
      if (!existsSync(bare)) await run('git', ['clone', '--bare', '--quiet', path.join(bundlesDir(dir), entry.bundle), bare], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() } });
    }
  }
  for (const member of raw.manifest.members as Array<Record<string, unknown>>) {
    await db().query('insert into brain_members (brain_id, user_id, email, role) values ($1,$2,$3,$4) on conflict (brain_id, user_id) do update set role = excluded.role, email = excluded.email', [member.brain_id, member.user_id, member.email, member.role]);
    members++;
  }
  for (const invite of raw.manifest.invites as Array<Record<string, unknown>>) {
    await db().query('insert into brain_invites (id, brain_id, email, role, invited_by, expires_at) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing', [invite.id, invite.brain_id, invite.email, invite.role, invite.invited_by, invite.expires_at]);
  }
  return { brains: raw.brains.length, members };
}

export async function listBackupBundles(dir: string): Promise<string[]> {
  try { return await readdir(bundlesDir(dir)); } catch { return []; }
}

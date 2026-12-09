/**
 * Hosted backup and restore. A backup is one folder (or the same keys in R2):
 * one git bundle per hosted brain plus membership.json with members,
 * invites and, when the sessions database is reachable, access token rows
 * (hashes only, the tokens themselves are never stored anywhere).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { db } from '../db/client.js';
import { loadHostedConfig } from '../config.js';
import { ToolRefusal } from '../tools/shared.js';

const run = promisify(execFile);

export interface BackupManifest { created_at: string; brains: Array<{ id: string; slug: string; bundle: string }>; members: unknown[]; invites: unknown[]; access_tokens: unknown[]; skipped?: string[] }

function bundlesDir(dir: string): string { return path.join(dir, 'bundles'); }

export async function backupHostedToDir(dir: string): Promise<BackupManifest> {
  const config = loadHostedConfig();
  if (!config) throw new ToolRefusal('Hosted brains are not enabled on this server.');
  await mkdir(bundlesDir(dir), { recursive: true });
  const { rows: brains } = await db().query<{ id: string; hosted_slug: string }>("select id, hosted_slug from brains where kind = 'hosted' order by id");
  const manifest: BackupManifest = { created_at: new Date().toISOString(), brains: [], members: [], invites: [], access_tokens: [], skipped: [] };
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const brain of brains) {
    const bare = path.join(config.dir, `${brain.hosted_slug}.git`);
    if (!existsSync(bare)) { manifest.skipped!.push(`${brain.id}: no repo on disk`); continue; }
    const bundle = `${brain.hosted_slug}.bundle`;
    try {
      await run('git', ['--git-dir', bare, 'rev-parse', '--verify', 'refs/heads/main'], { env: gitEnv });
      await run('git', ['--git-dir', bare, 'bundle', 'create', path.join(bundlesDir(dir), bundle), '--all'], { env: gitEnv });
    } catch { manifest.skipped!.push(`${brain.id}: empty repo, no bundle`); continue; }
    manifest.brains.push({ id: brain.id, slug: brain.hosted_slug, bundle });
  }
  manifest.members = (await db().query('select * from brain_members order by brain_id, user_id')).rows;
  manifest.invites = (await db().query('select * from brain_invites order by brain_id, email')).rows;
  try {
    const { sessionsDb, sessionsEnabled } = await import('../sessions/db.js');
    if (sessionsEnabled()) manifest.access_tokens = (await sessionsDb().query('select id, token_hash, workos_user_id, name, brains, created_at, last_used_at from brain_mcp.access_tokens order by id')).rows;
  } catch { /* tokens are a bonus; membership is the requirement */ }
  // Brain rows themselves (kind, owner, slug) are needed to restore.
  const brainRows = (await db().query("select * from brains where kind = 'hosted' order by id")).rows;
  await writeFile(path.join(dir, 'membership.json'), JSON.stringify({ manifest, brains: brainRows }, null, 2), 'utf8');
  return manifest;
}

export async function restoreHostedFromDir(dir: string, opts: { forceEmptyTarget?: boolean } = {}): Promise<{ brains: number; members: number; tokens: number; skipped: string[] }> {
  const config = loadHostedConfig();
  if (!config) throw new ToolRefusal('Hosted brains are not enabled on this server.');
  const force = opts.forceEmptyTarget === true;
  const existing = await db().query<{ n: string }>("select count(*) as n from brains where kind = 'hosted'");
  if (Number(existing.rows[0]!.n) > 0 && !force) throw new ToolRefusal('Refusing to restore over existing hosted brains. Restore into an empty database, or delete the hosted brains first and pass --force-empty-target.');
  // Tokens: a revoked token is a deleted row, so inserting backup rows into a
  // live table revives it. Refuse unless forced; forced means replace.
  let sessionsDbFn: (( ) => import('pg').Pool) | null = null;
  let sessionsOn = false;
  let skipTokens = false;
  try {
    const mod = await import('../sessions/db.js');
    sessionsOn = mod.sessionsEnabled();
    if (sessionsOn) sessionsDbFn = mod.sessionsDb;
  } catch { sessionsOn = false; }
  if (sessionsOn && sessionsDbFn) {
    try {
      const { rows: tc } = await sessionsDbFn().query<{ n: string }>('select count(*) as n from brain_mcp.access_tokens');
      // A live tokens table is never written to, even when forced: a token revoked after the
      // backup would come back, and tokens made since would be lost. Users make new ones.
      if (Number(tc[0]!.n) > 0) skipTokens = true;
    } catch (e) { if (e instanceof ToolRefusal) throw e; /* no tokens table yet: nothing to protect */ }
  }
  const raw = JSON.parse(await readFile(path.join(dir, 'membership.json'), 'utf8')) as { manifest: BackupManifest; brains: Array<Record<string, unknown>> };
  await mkdir(config.dir, { recursive: true });
  for (const entry of raw.manifest.brains) {
    const bare = path.join(config.dir, `${entry.slug}.git`);
    if (existsSync(bare)) throw new ToolRefusal(`Refusing to restore ${entry.id}: a repo already exists at ${bare}. Move it away first so restore does not silently keep the wrong repo.`);
  }
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  let members = 0;
  const restoredBrains: Array<Record<string, unknown>> = [];
  for (const brain of raw.brains) {
    await db().query(
      `insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch, installation_id, kind, hosted_slug, profile, last_indexed_commit)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,null) on conflict (id) do update set kind = excluded.kind, hosted_slug = excluded.hosted_slug, last_indexed_commit = null`,
      [brain.id, brain.owner_workos_user_id, brain.owner_github_login, brain.repo_owner, brain.repo_name, brain.default_branch, brain.installation_id, brain.kind, brain.hosted_slug, brain.profile],
    );
    restoredBrains.push(brain);
    const entry = raw.manifest.brains.find((b) => b.id === brain.id);
    if (entry) {
      const bare = path.join(config.dir, `${entry.slug}.git`);
      if (existsSync(bare)) throw new ToolRefusal(`Refusing to restore ${brain.id}: a repo already exists at ${bare}. Move it away first so restore does not silently keep the wrong repo.`);
      await run('git', ['clone', '--bare', '--quiet', path.join(bundlesDir(dir), entry.bundle), bare], { env: gitEnv });
    }
  }
  for (const member of raw.manifest.members as Array<Record<string, unknown>>) {
    await db().query('insert into brain_members (brain_id, user_id, email, role) values ($1,$2,$3,$4) on conflict (brain_id, user_id) do update set role = excluded.role, email = excluded.email', [member.brain_id, member.user_id, member.email, member.role]);
    members++;
  }
  for (const invite of raw.manifest.invites as Array<Record<string, unknown>>) {
    await db().query('insert into brain_invites (id, brain_id, email, role, invited_by, expires_at) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing', [invite.id, invite.brain_id, invite.email, invite.role, invite.invited_by, invite.expires_at]);
  }
  let tokens = 0;
  try {
    const { sessionsDb, sessionsEnabled } = await import('../sessions/db.js');
    if (sessionsEnabled() && !skipTokens) {
      for (const token of (raw.manifest.access_tokens ?? []) as Array<Record<string, unknown>>) {
        if (!token.token_hash) continue;
        await sessionsDb().query('insert into brain_mcp.access_tokens (id, token_hash, workos_user_id, name, brains, created_at) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing', [token.id, token.token_hash, token.workos_user_id, token.name, token.brains, token.created_at]);
        tokens++;
      }
    }
  } catch { /* sessions db optional */ }
  // Rebuild the search index: last_indexed_commit was nulled, so search is not silently empty.
  const { indexBrainAtCommit } = await import('../indexer/sync.js');
  const { hostedHead } = await import('./store.js');
  for (const brain of restoredBrains) {
    const slug = String(brain.hosted_slug ?? '');
    if (!slug) continue;
    try {
      const head = await hostedHead(slug);
      const { rows } = await db().query('select * from brains where id = $1', [brain.id]);
      if (rows[0] && head) await indexBrainAtCommit(rows[0], head);
    } catch (e) { console.error(JSON.stringify({ level: 'warn', at: 'restore.reindex', brain: brain.id, message: String(e) })); }
  }
  return { brains: raw.brains.length, members, tokens, skipped: raw.manifest.skipped ?? [] };
}

export async function downloadBackupFromR2(dir: string, date: string): Promise<void> {
  const { loadR2Config, backupBucket, BACKUP_PREFIX } = await import('../config.js');
  const r2 = loadR2Config();
  const bucket = backupBucket();
  if (!r2 || !bucket) throw new ToolRefusal('R2 is not configured, so there is no backup to download.');
  const { S3Client, GetObjectCommand, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
  const client = new S3Client({ region: 'auto', endpoint: r2.endpoint ?? `https://${r2.accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey }, forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  const prefix = `${BACKUP_PREFIX}${date}/`;
  const keys: string[] = [];
  let continuation: string | undefined;
  do {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: continuation }));
    keys.push(...(listed.Contents ?? []).map((o) => o.Key).filter((k): k is string => Boolean(k)));
    continuation = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (continuation);
  if (!keys.length) throw new ToolRefusal(`No backup found in bucket ${bucket} under ${prefix}.`);
  await mkdir(dir, { recursive: true });
  for (const key of keys) {
    const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const bytes = await obj.Body!.transformToByteArray();
    const rel = key.slice(prefix.length);
    await mkdir(path.join(dir, path.dirname(rel)), { recursive: true });
    await writeFile(path.join(dir, rel), bytes);
  }
}

export async function restoreHostedFromR2(date: string, opts: { forceEmptyTarget?: boolean } = {}): Promise<{ brains: number; members: number; tokens: number; skipped: string[] }> {
  const tmp = path.join(os.tmpdir(), `brain-restore-${date}`);
  try {
    await downloadBackupFromR2(tmp, date);
    return await restoreHostedFromDir(tmp, opts);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function listBackupBundles(dir: string): Promise<string[]> {
  try { return await readdir(bundlesDir(dir)); } catch { return []; }
}

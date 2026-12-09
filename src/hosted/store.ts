/**
 * Hosted brain storage: one bare git repo per brain on a local volume.
 * All git calls use execFile with an argv array, never a shell, and every
 * path is built from a validated slug, never from raw user input.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { loadHostedConfig } from '../config.js';
import { ToolRefusal } from '../tools/shared.js';
import type { RepoFile } from '../github/repo.js';
import type { PageCommit } from '../github/repo.js';

const run = promisify(execFile);
const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;

export function validateSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SLUG.test(slug) || slug.includes('..')) throw new ToolRefusal('Brain name must be 2 to 63 lowercase letters, digits or dashes.');
  return slug;
}

export function hostedBrainId(slug: string): string {
  return `hosted/${validateSlug(slug)}`;
}

export function slugOfBrainId(brainId: string): string {
  if (!brainId.startsWith('hosted/')) throw new ToolRefusal('Not a hosted brain.');
  return validateSlug(brainId.slice('hosted/'.length));
}

function barePath(slug: string): string {
  const config = loadHostedConfig();
  if (!config) throw new ToolRefusal('Hosted brains are not enabled on this server.');
  const root = path.resolve(config.dir);
  const repo = path.resolve(root, `${validateSlug(slug)}.git`);
  if (!repo.startsWith(root + path.sep)) throw new ToolRefusal('Invalid brain path.');
  return repo;
}

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  return stdout;
}

const IDENTITY = ['-c', 'user.name=brain-mcp', '-c', 'user.email=brain-mcp@localhost', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'];

export async function createHostedRepo(slugRaw: string, title: string): Promise<{ commit: string }> {
  const slug = validateSlug(slugRaw);
  const bare = barePath(slug);
  if (existsSync(bare)) throw new ToolRefusal(`A hosted brain named ${slug} already exists.`);
  await mkdir(path.dirname(bare), { recursive: true });
  try {
  await git([...IDENTITY, 'init', '--bare', bare]);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'brain-hosted-'));
  try {
    await git(['clone', bare, tmp]);
    await mkdir(path.join(tmp, 'wiki'), { recursive: true });
    const safeTitle = title.replace(/[\r\n#]/g, ' ').slice(0, 120) || slug;
    await writeFile(path.join(tmp, 'wiki', 'index.md'), `# ${safeTitle}\n\n## Claims\n\n`, 'utf8');
    await writeFile(path.join(tmp, 'README.md'), `# ${safeTitle}\n\nA hosted brain. Pages are markdown in git.\n`, 'utf8');
    await git([...IDENTITY, 'add', '-A'], tmp);
    await git([...IDENTITY, 'commit', '-m', 'brain: create hosted brain'], tmp);
    await git(['push', 'origin', 'HEAD:main'], tmp);
    const commit = (await git(['rev-parse', 'HEAD'], tmp)).trim();
    return { commit };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  } catch (error) {
    await rm(bare, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function hostedHead(slug: string): Promise<string> {
  return (await git(['--git-dir', barePath(slug), 'rev-parse', 'refs/heads/main'])).trim();
}

export async function readHostedFiles(slug: string, commit: string): Promise<Map<string, RepoFile>> {
  const bare = barePath(slug);
  const listing = await git(['--git-dir', bare, 'ls-tree', '-r', '-z', commit]);
  const files = new Map<string, RepoFile>();
  for (const entry of listing.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(' ');
    const filePath = entry.slice(tab + 1);
    if (meta[1] !== 'blob' || !filePath || filePath.includes('\\') || filePath.split('/').some((s) => s === '..' || s === '.')) continue;
    const { stdout } = await run('git', ['--git-dir', bare, 'show', `${commit}:${filePath}`], { maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' as never, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).catch(() => ({ stdout: Buffer.alloc(0) as never }));
    const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const file: RepoFile = { path: filePath, bytes: buffer.length, sha256 };
    if (buffer.length <= 1_000_000 && !buffer.includes(0)) file.text = buffer.toString('utf8');
    files.set(filePath, file);
  }
  return files;
}

export async function hostedPageDates(slug: string, commit: string, paths: string[]): Promise<Map<string, PageCommit>> {
  const bare = barePath(slug);
  const out = new Map<string, PageCommit>();
  for (const p of paths) {
    try {
      const line = (await git(['--git-dir', bare, 'log', '-1', '--format=%H %aI', commit, '--', p])).trim();
      if (line) { const [sha, at] = line.split(' '); if (sha && at) out.set(p, { sha, at }); }
    } catch { /* undated is fine */ }
  }
  return out;
}

export async function readHostedPage(slug: string, page: string, ref = 'main'): Promise<{ content: string; sha: string | null }> {
  const bare = barePath(slug);
  try {
    const content = await git(['--git-dir', bare, 'show', `${ref}:${page}`]);
    const sha = (await git(['--git-dir', bare, 'rev-parse', `${ref}:${page}`])).trim();
    return { content, sha };
  } catch {
    return { content: '', sha: null };
  }
}

/** One direct commit on main. Re-applies once on a moved head, like the GitHub path. */
export async function commitHostedEdit(slug: string, pageRaw: string, apply: (c: string) => string, message: string): Promise<{ sha: string; page: string }> {
  let page = pageRaw;
  while (page.startsWith('./')) page = page.slice(2);
  if (page.startsWith('/') || page.includes('\\') || /[\r\n]/.test(page) || page.split('/').some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git') || !page.toLowerCase().endsWith('.md')) throw new ToolRefusal(`Refusing to write to ${pageRaw}: hosted pages must be repo-relative markdown outside .git.`);
  const bare = barePath(slug);
  for (let attempt = 0; attempt < 2; attempt++) {
    const headBefore = await hostedHead(slug);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'brain-hosted-'));
    try {
      await git(['clone', '--quiet', bare, tmp]);
      await git([...IDENTITY, 'checkout', '--quiet', 'main'], tmp);
      const full = path.join(tmp, page);
      if (!path.resolve(full).startsWith(path.resolve(tmp) + path.sep)) throw new ToolRefusal('Invalid page path.');
      let current = '';
      try { current = await readFile(full, 'utf8'); } catch { current = ''; }
      const next = apply(current);
      if (next === current) throw new ToolRefusal(`That change is already the state of ${page}; nothing to commit.`);
      const config = loadHostedConfig();
      if (config && Buffer.byteLength(next, 'utf8') > config.maxPageKb * 1024) throw new ToolRefusal(`Page ${page} would pass the ${config.maxPageKb} KB limit.`);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, next, 'utf8');
      await git([...IDENTITY, 'add', '--', page], tmp);
      await git([...IDENTITY, 'commit', '-m', message], tmp);
      const headAfterPush = await hostedHead(slug).catch(() => headBefore);
      if (attempt === 0 && headAfterPush !== headBefore) continue;
      await git(['push', 'origin', 'HEAD:main'], tmp);
      const sha = (await git(['rev-parse', 'HEAD'], tmp)).trim();
      return { sha, page };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  throw new ToolRefusal('The brain changed twice while writing. Try again.');
}

export async function hostedRecentCommits(slug: string, limit = 20): Promise<Array<{ sha: string; message: string; date: string | null }>> {
  const bare = barePath(slug);
  const out = await git(['--git-dir', bare, 'log', `-${limit}`, '--format=%H%x09%aI%x09%s', 'main']).catch(() => '');
  return out.split('\n').filter(Boolean).map((line) => { const [sha, date, ...rest] = line.split('\t'); return { sha: sha ?? '', date: date ?? null, message: rest.join('\t') }; });
}

export async function hostedTree(slug: string): Promise<Array<{ path: string; bytes: number }>> {
  const bare = barePath(slug);
  const listing = await git(['--git-dir', bare, 'ls-tree', '-r', '--format=%(objectmode) %(objecttype) %(objectsize) %(path)', 'main']).catch(() => '');
  return listing.split('\n').filter(Boolean).map((line) => { const parts = line.split(' '); return { bytes: Number(parts[2] ?? 0), path: parts.slice(3).join(' ') }; }).filter((e) => /\.md$/i.test(e.path));
}

export function parseCountObjects(out: string): number {
  let kb = 0;
  for (const line of out.split('\n')) {
    const [key, value] = line.split(':');
    if (key && ['size', 'size-pack', 'size-garbage'].includes(key.trim())) kb += Number(value?.trim() ?? 0) || 0;
  }
  return kb * 1024;
}
export async function hostedStorageBytes(slug: string): Promise<number> {
  const bare = barePath(slug);
  try { const s = await stat(bare); void s; } catch { return 0; }
  const out = await git(['--git-dir', bare, 'count-objects', '-v']).catch(() => '');
  return parseCountObjects(out);
}
export async function removeHostedRepo(slugRaw: string): Promise<void> {
  try { await rm(barePath(slugRaw), { recursive: true, force: true }); } catch { /* best effort */ }
}

export function hostedRepoExists(slug: string): boolean {
  try { return existsSync(barePath(slug)); } catch { return false; }
}

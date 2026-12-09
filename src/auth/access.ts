/**
 * Authorization.
 *
 * WorkOS answers *who this is*. The GitHub API answers *which brains they may
 * read*. There is deliberately no second permission list in this database: a
 * brain is a repo, and repo access is GitHub's to state. The answer is cached for
 * a minute and re-checked on refresh, so someone removed from a repo loses access
 * without a deploy.
 */
import { loadConfig } from '../config.js';
import { isPokebotsPrincipal } from './pokebots.js';
import { isScopedPrincipal, scopeOf } from './tokens.js';
import { db } from '../db/client.js';
import { appOctokit, githubLoginForAccountId, installationOctokit } from '../github/app.js';
import { resolveProfile } from '../profiles/index.js';
import { ToolRefusal } from '../tools/shared.js';
import { hostedEnabled } from '../config.js';
import { isHosted } from '../github/store.js';
import { acceptInvitesFor, roleOf, type Role } from '../hosted/members.js';
import { verifiedEmailOf } from './identity.js';
import type { BrainRow } from '../types.js';

export type { Role };

/** Hosted role for a caller, materializing a verified-email invite first. Null means no access. */
export async function hostedRole(brain: BrainRow, userId: string): Promise<Role | null> {
  if (brain.owner_workos_user_id === userId) return 'owner';
  if (isPokebotsPrincipal(userId)) return null;
  let role = await roleOf(brain.id, userId);
  if (role) return role;
  if (isScopedPrincipal(userId)) return null;
  const email = await verifiedEmailOf(userId).catch(() => null);
  if (!email) return null;
  await acceptInvitesFor(userId, email);
  return roleOf(brain.id, userId);
}

export async function canReadHosted(brain: BrainRow, userId: string): Promise<boolean> {
  return (await hostedRole(brain, userId)) !== null;
}

export async function canWriteHosted(brain: BrainRow, userId: string): Promise<boolean> {
  const role = await hostedRole(brain, userId);
  return role === 'owner' || role === 'editor';
}

export async function canWriteHostedPrincipal(brain: BrainRow, principal: string): Promise<boolean> {
  const caller = await resolveCaller(principal);
  if (!caller) return false;
  if (isScopedPrincipal(principal)) return false;
  return canWriteHosted(brain, caller.userId);
}

/** Denied access to a brain. A ToolRefusal, so the caller reads it as a tool
 * error and can correct the call rather than seeing a transport failure. */
export class Forbidden extends ToolRefusal {}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const identityCache = new Map<string, CacheEntry<string | null>>();
const accessCache = new Map<string, CacheEntry<boolean>>();
const pushCache = new Map<string, CacheEntry<boolean>>();

function readCache<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function writeCache<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number): T {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

/**
 * Who a principal acts as, and which brains it is limited to. A WorkOS user id
 * is itself, unlimited. A scoped token (`pat:<id>`) is its user, limited to
 * the token's brains, read fresh each time; null when the token is gone.
 */
interface Caller {
  userId: string;
  allow: Set<string> | null;
}
async function resolveCaller(principal: string): Promise<Caller | null> {
  if (!isScopedPrincipal(principal)) return { userId: principal, allow: null };
  const scope = await scopeOf(principal);
  return scope ? { userId: scope.workosUserId, allow: scope.brains } : null;
}

/** The GitHub login behind a WorkOS user, via their linked GitHub identity. */
export async function githubLoginForWorkosUser(
  workosUserId: string,
  options?: { refresh: true },
): Promise<string | null> {
  if (isScopedPrincipal(workosUserId)) {
    const caller = await resolveCaller(workosUserId);
    return caller ? githubLoginForWorkosUser(caller.userId) : null;
  }
  if (isPokebotsPrincipal(workosUserId)) return null;
  const cached = options?.refresh ? undefined : readCache(identityCache, workosUserId);
  if (cached !== undefined) return cached;
  // A background refresh keeps the last good login when WorkOS or GitHub fails.
  const previous = options?.refresh ? readCache(identityCache, workosUserId) : undefined;
  const failed = () => (previous ? previous : writeCache(identityCache, workosUserId, null, 30_000));

  const config = loadConfig();
  const response = await fetch(
    `https://api.workos.com/user_management/users/${encodeURIComponent(workosUserId)}/identities`,
    { headers: { Authorization: `Bearer ${config.workosApiKey}` } },
  );
  if (!response.ok) return failed();

  const body = (await response.json()) as Array<{ idp_id?: string; provider?: string; type?: string }> | {
    data?: Array<{ idp_id?: string; provider?: string }>;
  };
  const identities = Array.isArray(body) ? body : (body.data ?? []);
  const github = identities.find((i) => /github/i.test(i.provider ?? ''));
  if (!github?.idp_id) return failed();

  const login = await githubLoginForAccountId(github.idp_id);
  // Identity is stable; cache it longer than repo access, which is not.
  return writeCache(identityCache, workosUserId, login, 15 * 60_000);
}

/** Does this GitHub login have read access to the brain's repo? */
export async function canReadBrain(brain: BrainRow, githubLogin: string | null): Promise<boolean> {
  if (!githubLogin) return false;
  if (githubLogin.toLowerCase() === brain.owner_github_login.toLowerCase()) return true;
  if (!brain.installation_id) return false;

  const key = `${brain.id}::${githubLogin.toLowerCase()}`;
  const cached = readCache(accessCache, key);
  if (cached !== undefined) return cached;

  const ttl = loadConfig().accessCacheTtlMs;
  try {
    const octokit = await installationOctokit(brain.installation_id);
    const response = await octokit.request('GET /repos/{owner}/{repo}/collaborators/{username}', {
      owner: brain.repo_owner,
      repo: brain.repo_name,
      username: githubLogin,
    });
    return writeCache(accessCache, key, response.status === 204, ttl);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404) return writeCache(accessCache, key, false, ttl);
    // A 403 means the App cannot answer the question, not that access exists.
    // Fail closed and say so in the log rather than guessing.
    console.error(
      JSON.stringify({
        level: 'warn',
        at: 'access.canReadBrain',
        brain: brain.id,
        status,
        message: 'collaborator check failed; denying',
      }),
    );
    return writeCache(accessCache, key, false, 10_000);
  }
}

/**
 * Does this GitHub login have write (push) access to the brain's repo? Asked of
 * GitHub the same way as read access, and cached for the same minute.
 */
export async function canWriteBrain(brain: BrainRow, githubLogin: string | null): Promise<boolean> {
  if (!githubLogin) return false;
  if (githubLogin.toLowerCase() === brain.owner_github_login.toLowerCase()) return true;
  return githubSaysCanPush(brain, githubLogin);
}

/** The push question put to GitHub itself, with no owner shortcut. */
async function githubSaysCanPush(brain: BrainRow, githubLogin: string): Promise<boolean> {
  if (!brain.installation_id) return false;

  const key = `${brain.id}::${githubLogin.toLowerCase()}`;
  const cached = readCache(pushCache, key);
  if (cached !== undefined) return cached;

  const ttl = loadConfig().accessCacheTtlMs;
  try {
    const octokit = await installationOctokit(brain.installation_id);
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
      owner: brain.repo_owner,
      repo: brain.repo_name,
      username: githubLogin,
    });
    // `permission` folds maintain into write; admin implies push.
    const permission = (data as { permission?: string }).permission;
    return writeCache(pushCache, key, permission === 'admin' || permission === 'write', ttl);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404) return writeCache(pushCache, key, false, ttl);
    console.error(
      JSON.stringify({
        level: 'warn',
        at: 'access.canWriteBrain',
        brain: brain.id,
        status,
        message: 'permission check failed; denying',
      }),
    );
    return writeCache(pushCache, key, false, 10_000);
  }
}

export async function getBrain(brainId: string): Promise<BrainRow | null> {
  const { rows } = await db().query<BrainRow>('select * from brains where id = $1', [brainId]);
  return rows[0] ?? null;
}

/**
 * Every brain this principal may read, checked against GitHub each time. A
 * scoped token sees only the brains on its list, and of those only the ones
 * its user can read today.
 */
export async function accessibleBrains(principal: string): Promise<BrainRow[]> {
  const caller = await resolveCaller(principal);
  if (!caller) return [];
  const workosUserId = caller.userId;
  const login = await githubLoginForWorkosUser(workosUserId);
  const { rows } = await db().query<BrainRow>('select * from brains order by id');
  // One membership query for every hosted brain, plus one invite sweep.
  let memberRoles = new Map<string, Role>();
  if (hostedEnabled() && !isPokebotsPrincipal(principal)) {
    if (!isScopedPrincipal(principal)) {
      const email = await verifiedEmailOf(workosUserId).catch(() => null);
      if (email) await acceptInvitesFor(workosUserId, email);
    }
    const { rows: ms } = await db().query<{ brain_id: string; role: Role }>('select brain_id, role from brain_members where user_id = $1', [workosUserId]);
    memberRoles = new Map(ms.map((m) => [m.brain_id, m.role]));
  }
  const allowed: BrainRow[] = [];
  for (const brain of rows) {
    if (caller.allow && !caller.allow.has(brain.id)) continue;
    if (isHosted(brain)) {
      if (!hostedEnabled()) continue;
      if (brain.owner_workos_user_id === workosUserId || memberRoles.has(brain.id)) allowed.push(brain);
      continue;
    }
    if (brain.owner_workos_user_id === workosUserId || (await canReadBrain(brain, login))) {
      allowed.push(brain);
    }
  }
  return allowed;
}

/**
 * Resolves the brain a call is scoped to and proves the caller may read it.
 * Every tool goes through here; nothing else loads a brain row for a request.
 */
export async function requireBrain(principal: string, requested?: string): Promise<BrainRow> {
  if (requested) {
    // Same message whether the brain is missing, forbidden or outside a
    // token's list: a caller must not be able to enumerate brain ids.
    const denied = new Forbidden(`No brain "${requested}" is available to you.`);
    const caller = await resolveCaller(principal);
    if (!caller || (caller.allow && !caller.allow.has(requested))) throw denied;
    const workosUserId = caller.userId;
    const brain = await getBrain(requested);
    if (!brain) throw denied;
    if (isHosted(brain)) {
      if (!hostedEnabled()) throw denied;
      if (brain.owner_workos_user_id === workosUserId || (await canReadHosted(brain, workosUserId))) return brain;
      throw denied;
    }
    if (brain.owner_workos_user_id === workosUserId) return brain;
    const login = await githubLoginForWorkosUser(workosUserId);
    if (await canReadBrain(brain, login)) return brain;
    throw denied;
  }

  const brains = await accessibleBrains(principal);
  if (brains.length === 1) return brains[0]!;
  if (brains.length === 0) {
    throw new Forbidden(
      'You have no brains yet. Install the GitHub App on a markdown repo and register it as a brain.',
    );
  }
  throw new Forbidden(
    `Name a brain. Yours: ${brains.map((b) => b.id).join(', ')}.`,
  );
}

/**
 * requireBrain, then proves the caller may also push to the brain's repo. Used
 * by writes that land without a pull request, such as adding a file.
 */
export async function requireBrainWriter(principal: string, requested?: string): Promise<BrainRow> {
  const brain = await requireBrain(principal, requested);
  const caller = await resolveCaller(principal);
  if (!caller) throw new Forbidden(`No brain "${brain.id}" is available to you.`);
  if (isHosted(brain)) {
    if (isScopedPrincipal(principal)) throw new Forbidden(`You can read ${brain.id} but not write to it: a scoped token cannot write. Use your own sign-in.`);
    if (await canWriteHosted(brain, caller.userId)) return brain;
    throw new Forbidden(`You can read ${brain.id} but not write to it: a viewer cannot write. Ask an owner to make you an editor.`);
  }
  if (brain.owner_workos_user_id === caller.userId) return brain;
  const login = await githubLoginForWorkosUser(caller.userId);
  if (await canWriteBrain(brain, login)) return brain;
  throw new Forbidden(`You can read ${brain.id} but not write to it: adding files needs push access to its repo.`);
}

/** Owner-only gate for member management on hosted brains. */
export async function requireBrainOwner(principal: string, requested?: string): Promise<BrainRow> {
  const brain = await requireBrain(principal, requested);
  const caller = await resolveCaller(principal);
  if (!caller) throw new Forbidden(`No brain "${brain.id}" is available to you.`);
  if (!isHosted(brain)) throw new Forbidden('Member management is only for hosted brains. GitHub brains use GitHub permissions.');
  if ((await hostedRole(brain, caller.userId)) === 'owner') return brain;
  throw new Forbidden('Only the brain owner can manage members.');
}

/**
 * Is this caller the brain's owner? The registered WorkOS user, or the GitHub
 * login the brain was registered under (case-insensitive), the same two ways
 * the read and write checks above recognise an owner.
 */
export function isBrainOwner(brain: BrainRow, workosUserId: string, githubLogin: string | null): boolean {
  if (brain.owner_workos_user_id === workosUserId) return true;
  return !!githubLogin && githubLogin.toLowerCase() === brain.owner_github_login.toLowerCase();
}

/**
 * May this write skip the pull request and commit straight to the default
 * branch? Only when the brain's profile turns direct writes on, the caller is
 * its owner, and GitHub itself says the caller's own login can push right now.
 * The last check skips the owner shortcut on purpose: the owner columns are a
 * registration-time snapshot, and an unreviewed commit to main should rest on
 * what GitHub says today. Anything else gets a pull request.
 */
export async function directWriteAllowed(
  brain: BrainRow,
  workosUserId: string,
  githubLogin: string | null,
): Promise<boolean> {
  if (isHosted(brain)) {
    if (isScopedPrincipal(workosUserId)) return false;
    return canWriteHosted(brain, workosUserId);
  }
  if (!resolveProfile(brain.profile).directWrites) return false;
  // A scoped token is a bot acting for its owner on a few brains. Its writes
  // are proposals a person reviews, never commits to main.
  if (isScopedPrincipal(workosUserId)) return false;
  if (!githubLogin || !isBrainOwner(brain, workosUserId, githubLogin)) return false;
  return githubSaysCanPush(brain, githubLogin);
}

/** Clears the caches. Used by offboarding, so revocation is immediate. */
export function clearAccessCaches(brainId?: string): void {
  if (!brainId) {
    accessCache.clear();
    pushCache.clear();
    identityCache.clear();
    return;
  }
  for (const cache of [accessCache, pushCache]) {
    for (const key of cache.keys()) if (key.startsWith(`${brainId}::`)) cache.delete(key);
  }
}

export { appOctokit };

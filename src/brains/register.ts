/**
 * Self-serve brains: a signed-in user registers a repo they administer.
 *
 * Two facts decide it, both asked of GitHub: the mcpbox-brain App is installed
 * on the repo (the install is the owner's consent), and the caller is an admin
 * of that repo. Nothing about who may register is stored in this database.
 * Caps (brains per user, repo size) are config, and a refusal says which one.
 */
import { loadConfig } from '../config.js';
import { db } from '../db/client.js';
import { findInstallationId, installationOctokit } from '../github/app.js';
import { resolveCommit } from '../github/repo.js';
import { indexBrainAtCommit } from '../indexer/sync.js';
import { ToolRefusal } from '../tools/shared.js';
import type { BrainRow } from '../types.js';

/** GitHub owner and repo names: letters, digits, dot, dash and underscore. */
const NAME = /^[A-Za-z0-9._-]+$/;

export interface RegisterCaller {
  /** The WorkOS user the new brain belongs to. */
  workosUserId: string;
  /** Their GitHub login, verified by GitHub sign-in or the App setup flow. */
  githubLogin: string;
}

export interface RegisterResult {
  brainId: string;
  branch: string;
  commit: string;
  pages: number;
  claims: number;
}

/** The page where the App is installed, for a refusal to hand out. */
export function installUrl(): string {
  return `https://github.com/apps/${loadConfig().githubAppSlug}/installations/new`;
}

/** Splits `owner/repo`, refusing anything GitHub would not accept as a name. */
export function parseRepoSlug(slug: string): { owner: string; repo: string } {
  const parts = slug.trim().split('/');
  const [owner, repo] = parts;
  if (parts.length !== 2 || !owner || !repo || !NAME.test(owner) || !NAME.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..' || owner.startsWith('_')) {
    throw new ToolRefusal('Give the repo as owner/name, for example acme/notes.');
  }
  return { owner, repo };
}

/**
 * Registers `slug` as a brain owned by the caller, then indexes it once. Every
 * refusal is a ToolRefusal, so the tool layer shows it as a plain message.
 */
export async function registerBrain(caller: RegisterCaller, slug: string, expectedInstallationId?: number): Promise<RegisterResult> {
  if (slug.trim().toLowerCase().startsWith('hosted/')) throw new ToolRefusal('The hosted/ prefix is reserved for hosted brains. Register a GitHub repo as owner/name instead.');
  const { owner, repo } = parseRepoSlug(slug);
  const config = loadConfig();
  const named = `${owner}/${repo}`;

  const installationId = await findInstallationId(owner, repo);
  if (!installationId) {
    throw new ToolRefusal(`The mcpbox-brain GitHub App is not installed on ${named}. Install it on that repo, then try again: ${installUrl()}`);
  }
  if (expectedInstallationId !== undefined && installationId !== expectedInstallationId) {
    throw new ToolRefusal(`The GitHub App installation for ${named} changed. Start setup again.`);
  }
  const octokit = await installationOctokit(installationId);

  // Admin, as GitHub states it. A 404 means not a collaborator at all; any
  // other failure fails closed rather than guessing.
  let permission: string | undefined;
  try {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
      owner,
      repo,
      username: caller.githubLogin,
    });
    permission = (data as { permission?: string }).permission;
  } catch (error) {
    if ((error as { status?: number }).status !== 404) {
      console.error(JSON.stringify({ level: 'warn', at: 'register', repo: named, message: 'permission check failed; refusing' }));
      throw new ToolRefusal(`GitHub could not confirm your access to ${named} just now. Try again in a minute.`);
    }
  }
  if (permission !== 'admin') {
    throw new ToolRefusal(`You need admin access to ${named} on GitHub to register it. Ask a repo admin, or ask GitHub for admin access.`);
  }

  // The repo's own names: a push webhook matches on these exact strings.
  const { data: info } = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
  const canonicalOwner = info.owner.login;
  const canonicalRepo = info.name;
  const brainId = `${canonicalOwner}/${canonicalRepo}`;

  const existing = await db().query('select 1 from brains where id = $1', [brainId]);
  if (existing.rowCount) throw new ToolRefusal(`Could not register ${brainId}. It may already be registered.`);

  const { rows: mine } = await db().query<{ n: string }>(
    'select count(*) as n from brains where owner_workos_user_id = $1',
    [caller.workosUserId],
  );
  if (Number(mine[0]!.n) >= config.maxBrainsPerUser) {
    throw new ToolRefusal(`You already have ${config.maxBrainsPerUser} brains, the limit for one account. Remove one before you register another.`);
  }

  if (info.size > config.maxBrainRepoKb) {
    throw new ToolRefusal(`${brainId} is ${info.size} KB, over the ${config.maxBrainRepoKb} KB limit for a brain. Nothing was registered.`);
  }

  const { rows } = await db().query<BrainRow>(
    `insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch, installation_id)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (id) do nothing
     returning *`,
    [brainId, caller.workosUserId, caller.githubLogin, canonicalOwner, canonicalRepo, info.default_branch, String(installationId)],
  );
  const brain = rows[0];
  if (!brain) throw new ToolRefusal(`Could not register ${brainId}. It may already be registered.`);

  try {
    const commit = await resolveCommit(octokit, canonicalOwner, canonicalRepo, info.default_branch);
    const result = await indexBrainAtCommit(brain, commit);
    return { brainId, branch: info.default_branch, commit, pages: result.pages, claims: result.claims };
  } catch (error) {
    // Index once or not at all: a brain with no rows would only confuse the owner.
    await db().query('delete from brains where id = $1', [brainId]);
    console.error(JSON.stringify({ level: 'error', at: 'register', brain: brainId, message: String(error) }));
    throw new ToolRefusal(`Could not read ${brainId} from GitHub. Nothing was registered; try again.`);
  }
}

/**
 * Self-serve registration. Only an admin of a repo, as GitHub says, may register
 * it; a repo already registered by someone else is never taken over; and the
 * caps refuse plainly. The App and GitHub are mocked, the repos are invented.
 */
import { once } from 'node:events';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const request = vi.fn();
const findInstallationId = vi.fn();
const indexBrainAtCommit = vi.fn();

vi.mock('../src/github/app.js', () => ({
  appOctokit: vi.fn(),
  githubLoginForAccountId: vi.fn(),
  findInstallationId: (...args: unknown[]) => findInstallationId(...args),
  installationOctokit: vi.fn(async () => ({ request })),
}));
vi.mock('../src/indexer/sync.js', () => ({
  indexBrainAtCommit: (...args: unknown[]) => indexBrainAtCommit(...args),
}));

// Config is read once, at first use. None of these is a secret.
for (const [name, value] of Object.entries({
  MCP_RESOURCE_URL: 'https://brain.mcpbox.dev/mcp',
  AUTHKIT_ISSUER: 'https://navigable-desert-09-staging.authkit.app',
  WORKOS_API_KEY: 'test-placeholder',
  WORKOS_CLIENT_ID: 'test-placeholder',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY_B64: 'Y2k=',
  GITHUB_WEBHOOK_SECRET: 'test-placeholder',
})) {
  process.env[name] ||= value;
}
process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/brain_test';
process.env.MAX_BRAINS_PER_USER = '2';
process.env.MAX_BRAIN_REPO_KB = '1000';
process.env.GITHUB_APP_SLUG = 'mcpbox-brain';

const { closeDb, db } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { registerBrain, parseRepoSlug } = await import('../src/brains/register.js');
const { registerBrainForCaller } = await import('../src/tools/brains.js');

const OWNER = 'register-test';
const ALICE = 'user_register_test_alice';
const MALLORY = 'user_register_test_mallory';
const CAP_USER = 'user_register_test_cap';

interface Fixture {
  /** GitHub's answer for the caller's permission; null means not a collaborator. */
  permission: string | null;
  /** Repo size in KB as GitHub reports it. */
  size: number;
}

/** A fake GitHub: answers the routes registerBrain asks, from one fixture. */
function github(fixture: Fixture) {
  request.mockImplementation(async (route: string, params: { owner: string; repo: string }) => {
    if (route === 'GET /repos/{owner}/{repo}/collaborators/{username}/permission') {
      if (fixture.permission === null) throw Object.assign(new Error('Not Found'), { status: 404 });
      return { data: { permission: fixture.permission } };
    }
    if (route === 'GET /repos/{owner}/{repo}') {
      return { data: { owner: { login: params.owner }, name: params.repo, default_branch: 'main', size: fixture.size } };
    }
    if (route === 'GET /repos/{owner}/{repo}/commits/{ref}') return { data: { sha: 'c0ffee1' } };
    throw new Error(`unexpected route ${route}`);
  });
}

async function brainOwner(id: string): Promise<string | null | undefined> {
  const { rows } = await db().query<{ owner_workos_user_id: string }>('select owner_workos_user_id from brains where id = $1', [id]);
  return rows[0]?.owner_workos_user_id;
}

async function seed(id: string, owner: string) {
  await db().query(
    `insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch, installation_id)
     values ($1, $2, $3, $4, $5, 'main', '1')`,
    [id, owner, OWNER, OWNER, id.split('/')[1]],
  );
}

beforeAll(async () => {
  await migrate();
});

beforeEach(async () => {
  request.mockReset();
  findInstallationId.mockReset().mockResolvedValue(555);
  indexBrainAtCommit.mockReset().mockResolvedValue({ pages: 3, claims: 7 });
  await db().query(`delete from brains where id like '${OWNER}/%'`);
});

afterAll(async () => {
  await db().query(`delete from brains where id like '${OWNER}/%'`);
  await closeDb();
});

describe('parseRepoSlug', () => {
  it('accepts owner/name and refuses anything else', () => {
    expect(parseRepoSlug('acme/notes')).toEqual({ owner: 'acme', repo: 'notes' });
    for (const bad of ['', 'acme', 'a/b/c', '../x', 'acme/..', 'acme/no spaces', '/notes']) {
      expect(() => parseRepoSlug(bad), bad).toThrow(/owner\/name/);
    }
  });
});

describe('register_brain', () => {
  it('refuses a caller who has write but not admin on the repo', async () => {
    github({ permission: 'write', size: 120 });
    await expect(registerBrain({ workosUserId: MALLORY, githubLogin: 'mallory' }, `${OWNER}/ops`)).rejects.toThrow(/admin access/);
    expect(await brainOwner(`${OWNER}/ops`)).toBeUndefined();
    expect(indexBrainAtCommit).not.toHaveBeenCalled();
  });

  it('refuses a caller who is not a collaborator on the repo at all', async () => {
    github({ permission: null, size: 120 });
    await expect(registerBrain({ workosUserId: MALLORY, githubLogin: 'mallory' }, `${OWNER}/ops`)).rejects.toThrow(/admin access/);
  });

  it('says where to install the App when it is not installed on the repo', async () => {
    findInstallationId.mockResolvedValue(null);
    await expect(registerBrain({ workosUserId: ALICE, githubLogin: 'alice' }, `${OWNER}/notes`)).rejects.toThrow(
      'https://github.com/apps/mcpbox-brain/installations/new',
    );
  });

  it('registers an admin repo for the caller and indexes it once', async () => {
    github({ permission: 'admin', size: 120 });
    const result = await registerBrain({ workosUserId: ALICE, githubLogin: 'alice' }, `${OWNER}/notes`);

    expect(result).toMatchObject({ brainId: `${OWNER}/notes`, branch: 'main', commit: 'c0ffee1', pages: 3, claims: 7 });
    expect(await brainOwner(`${OWNER}/notes`)).toBe(ALICE);
    const { rows } = await db().query('select owner_github_login, installation_id from brains where id = $1', [`${OWNER}/notes`]);
    expect(rows[0]).toEqual({ owner_github_login: 'alice', installation_id: '555' });
    expect(indexBrainAtCommit).toHaveBeenCalledTimes(1);
  });

  it('never takes over a repo someone already registered', async () => {
    await seed(`${OWNER}/notes`, ALICE);
    github({ permission: 'admin', size: 120 });
    await expect(registerBrain({ workosUserId: MALLORY, githubLogin: 'mallory' }, `${OWNER}/notes`)).rejects.toThrow(
      /may already be registered/,
    );
    expect(await brainOwner(`${OWNER}/notes`)).toBe(ALICE);
    expect(indexBrainAtCommit).not.toHaveBeenCalled();
  });

  it('refuses plainly at the brains-per-user cap', async () => {
    await seed(`${OWNER}/cap-one`, CAP_USER);
    await seed(`${OWNER}/cap-two`, CAP_USER);
    github({ permission: 'admin', size: 120 });
    await expect(registerBrain({ workosUserId: CAP_USER, githubLogin: 'cap' }, `${OWNER}/cap-three`)).rejects.toThrow(
      /already have 2 brains/,
    );
    expect(await brainOwner(`${OWNER}/cap-three`)).toBeUndefined();
  });

  it('refuses a repo over the size cap and registers nothing', async () => {
    github({ permission: 'admin', size: 5000 });
    await expect(registerBrain({ workosUserId: ALICE, githubLogin: 'alice' }, `${OWNER}/huge`)).rejects.toThrow(/KB limit/);
    expect(await brainOwner(`${OWNER}/huge`)).toBeUndefined();
  });

  it('unregisters again when the first index fails, so nothing is left half-made', async () => {
    github({ permission: 'admin', size: 120 });
    indexBrainAtCommit.mockRejectedValue(new Error('tarball unreadable'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(registerBrain({ workosUserId: ALICE, githubLogin: 'alice' }, `${OWNER}/broken`)).rejects.toThrow(
      /Nothing was registered/,
    );
    expect(await brainOwner(`${OWNER}/broken`)).toBeUndefined();
  });

  it('refuses a token limited to some brains, and a caller with no GitHub login', async () => {
    await expect(registerBrainForCaller('pat:tok_example', `${OWNER}/x`)).rejects.toThrow(/own account/);
  });
});

describe('GitHub App setup', () => {
  const web = { publicOrigin: 'https://brain.example', sessionSecret: 'example-test-secret-at-least-32-bytes' };
  const realFetch = globalThis.fetch;
  const slug = `${OWNER}/setup-notes`;

  async function withSetup(run: (get: (path: string, cookie?: string) => Promise<Response>) => Promise<void>, configured = true) {
    vi.stubEnv('GITHUB_APP_CLIENT_ID', configured ? 'test-client' : undefined);
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'test-secret');
    const { mountGitHubSetup } = await import('../src/web/github-setup.js');
    const app = express();
    mountGitHubSetup(app, web);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    try {
      await run((path, cookie = '') => realFetch(`http://127.0.0.1:${address.port}${path}`, {
        redirect: 'manual', headers: { cookie },
      }));
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  }

  async function session(userId: string) {
    const { SESSION_COOKIE, sessionCookieFor } = await import('../src/web/auth.js');
    return `${SESSION_COOKIE}=${sessionCookieFor(userId, web)}`;
  }

  async function callback(
    get: (path: string, cookie?: string) => Promise<Response>,
    installationId: number,
    callbackUser = MALLORY,
  ) {
    const start = await get(`/github/setup?installation_id=${installationId}&setup_action=install`, await session(MALLORY));
    expect(start.status).toBe(302);
    const authorization = new URL(start.headers.get('location')!);
    expect(authorization.origin).toBe('https://github.com');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    const setupCookie = start.headers.get('set-cookie')!.split(';')[0];
    return get(`/github/setup?code=test-code&state=${authorization.searchParams.get('state')}`,
      `${await session(callbackUser)}; ${setupCookie}`);
  }

  function githubUserToken(authorized = true) {
    const githubFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === 'github.com' && url.pathname === '/login/oauth/access_token') {
        expect(init?.body).toBeInstanceOf(URLSearchParams);
        expect((init!.body as URLSearchParams).get('code_verifier')).toBeTruthy();
        return Response.json({ access_token: 'example-user-token' });
      }
      expect(url.hostname).toBe('api.github.com');
      expect(new Headers(init?.headers).get('authorization')).toBe('token example-user-token');
      if (url.pathname === '/user') return Response.json({ login: 'verified-login' });
      expect(url.pathname).toBe(`/user/installations/${authorized ? 555 : 999}/repositories`);
      const result = authorized
        ? Response.json({ total_count: 1, repositories: [{ full_name: slug }] })
        : Response.json({ message: 'Not Found' }, { status: 404 });
      Object.defineProperty(result, 'url', { value: url.href });
      return result;
    });
    vi.stubGlobal('fetch', githubFetch);
    return githubFetch;
  }

  it('reports missing configuration before asking the user to sign in', async () => {
    await withSetup(async get => {
      const response = await get('/github/setup?installation_id=555');
      expect(response.status).toBe(503);
      expect(await response.text()).toContain('not configured');
    }, false);
  });

  it('preserves the installation query through web sign-in', async () => {
    await withSetup(async get => {
      const path = '/github/setup?installation_id=555&setup_action=install';
      const response = await get(path);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(`/login?next=${encodeURIComponent(path)}`);
    });
  });

  it('refuses a setup callback from a different web account', async () => {
    await withSetup(async get => {
      const githubFetch = githubUserToken();
      const response = await callback(get, 555, ALICE);
      expect(response.status).toBe(403);
      expect(githubFetch).not.toHaveBeenCalled();
    });
  });

  it('refuses a forged installation id outside the GitHub user token’s access', async () => {
    await withSetup(async get => {
      githubUserToken(false);
      const response = await callback(get, 999);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('installation is unavailable');
      expect(findInstallationId).not.toHaveBeenCalled();
    });
  });

  it('skips a repo when the verified GitHub login lacks admin', async () => {
    await withSetup(async get => {
      githubUserToken();
      github({ permission: 'write', size: 120 });
      const response = await callback(get, 555);
      expect(await response.text()).toContain('You need admin access');
      expect(await brainOwner(slug)).toBeUndefined();
      expect(indexBrainAtCommit).not.toHaveBeenCalled();
    });
  });

  it('skips a repo already registered to a different account', async () => {
    await withSetup(async get => {
      githubUserToken();
      github({ permission: 'admin', size: 120 });
      await seed(slug, ALICE);
      const response = await callback(get, 555);
      expect(await response.text()).toContain('may already be registered');
      expect(await brainOwner(slug)).toBe(ALICE);
      expect(indexBrainAtCommit).not.toHaveBeenCalled();
    });
  });

  it('registers and indexes an admin repo for the signed-in web account', async () => {
    await withSetup(async get => {
      githubUserToken();
      github({ permission: 'admin', size: 120 });
      const response = await callback(get, 555);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('registered as a brain');
      expect(await brainOwner(slug)).toBe(MALLORY);
      expect(request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/collaborators/{username}/permission',
        expect.objectContaining({ username: 'verified-login' }));
      expect(indexBrainAtCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: slug }), 'c0ffee1');
    });
  });
});

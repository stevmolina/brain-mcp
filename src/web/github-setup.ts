import { createHash, randomBytes } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import type express from 'express';
import { registerBrain } from '../brains/register.js';
import { loadGitHubSetupConfig, type WebConfig } from '../config.js';
import { ToolRefusal } from '../tools/shared.js';
import { readCookie, sign, unsign, webUser } from './auth.js';

const SETUP = '/github/setup';
const COOKIE = 'bm_github_setup';
const TTL_SECONDS = 600;

interface PendingSetup {
  state: string;
  verifier: string;
  installationId: number;
  userId: string;
  exp: number;
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function page(res: express.Response, status: number, body: string): void {
  res.status(status).type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>GitHub setup · Agent Brain</title>
<style>
body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
li{margin:.5rem 0}
</style>
</head>
<body><header><a href="/">Agent Brain</a></header><main><h1>GitHub setup</h1>${body}</main></body>
</html>`);
}

function setupCookie(res: express.Response, web: WebConfig, value: string, maxAge: number): void {
  res.cookie(COOKIE, value, {
    path: SETUP,
    httpOnly: true,
    sameSite: 'lax',
    secure: web.publicOrigin.startsWith('https://'),
    maxAge: maxAge * 1000,
  });
}

async function authorizedRepos(
  config: NonNullable<ReturnType<typeof loadGitHubSetupConfig>>,
  pending: PendingSetup,
  code: string,
  callback: string,
) {
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      code_verifier: pending.verifier,
      redirect_uri: callback,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const { access_token: token } = await response.json() as { access_token?: unknown };
  if (!response.ok || typeof token !== 'string' || !token) throw new Error('GitHub code exchange failed');

  const github = new Octokit({ auth: token });
  const { data: user } = await github.rest.users.getAuthenticated();
  // This user-token endpoint returns 404 for installations outside the user's access.
  const repos = await github.paginate('GET /user/installations/{installation_id}/repositories', {
    installation_id: pending.installationId,
    per_page: 100,
  });
  return { login: user.login, repos };
}

export function mountGitHubSetup(app: express.Express, web: WebConfig | null): void {
  const config = loadGitHubSetupConfig();

  app.get(SETUP, async (req, res) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    });

    if (!config || !web) {
      page(res, 503, '<p>GitHub setup is not configured on this server.</p>');
      return;
    }

    const userId = webUser(req, web);
    const callback = new URL(SETUP, web.publicOrigin).href;
    if (req.query.code === undefined && req.query.state === undefined && req.query.error === undefined) {
      const rawId = req.query.installation_id;
      const installationId = typeof rawId === 'string' && /^[1-9]\d*$/.test(rawId) ? Number(rawId) : NaN;
      if (!Number.isSafeInteger(installationId)) {
        page(res, 400, '<p>Start setup from your GitHub App installation.</p>');
        return;
      }
      if (!userId) {
        res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
        return;
      }

      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const pending: PendingSetup = { state, verifier, installationId, userId, exp: Date.now() + TTL_SECONDS * 1000 };
      setupCookie(res, web, sign(pending, web.sessionSecret), TTL_SECONDS);
      const url = new URL('https://github.com/login/oauth/authorize');
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: callback,
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }).toString();
      res.redirect(302, url.href);
      return;
    }

    const pending = unsign<PendingSetup>(readCookie(req, COOKIE), web.sessionSecret);
    const code = req.query.code;
    if (!pending || pending.userId !== userId || req.query.state !== pending.state) {
      page(res, 403, '<p>GitHub setup could not verify this request. Start again from your GitHub App installation.</p>');
      return;
    }
    setupCookie(res, web, '', 0);
    if (typeof code !== 'string' || !code) {
      page(res, 400, '<p>GitHub authorization was not completed. Start again from your GitHub App installation.</p>');
      return;
    }

    let authorized: Awaited<ReturnType<typeof authorizedRepos>>;
    try {
      authorized = await authorizedRepos(config, pending, code, callback);
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        page(res, 403, '<p>This installation is unavailable to your GitHub account.</p>');
      } else {
        page(res, 502, '<p>GitHub could not verify your installation. Start again from your GitHub App installation.</p>');
      }
      return;
    }

    const results: string[] = [];
    for (const repo of authorized.repos) {
      try {
        const result = await registerBrain({ workosUserId: pending.userId, githubLogin: authorized.login }, repo.full_name, pending.installationId);
        results.push(`<li><strong>${escapeHtml(result.brainId)}</strong> registered as a brain.</li>`);
      } catch (error) {
        const reason = error instanceof ToolRefusal ? error.message : 'Registration failed. Try again later.';
        results.push(`<li><strong>${escapeHtml(repo.full_name)}</strong> skipped. ${escapeHtml(reason)}</li>`);
      }
    }
    const summary = results.length ? `<ul>${results.join('')}</ul>` : '<p>No repositories are available to this GitHub account on this installation.</p>';
    page(res, 200, `${summary}<p>Ask your agent to call <code>list_brains</code> to see your brains.</p>`);
  });
}

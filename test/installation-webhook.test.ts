/**
 * GitHub says an App was uninstalled, or a repo was taken out of it: the brains
 * that installation covers go with it, and only those. Signed deliveries only.
 * The brains are invented.
 */
import { createHmac } from 'node:crypto';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SECRET = 'test-webhook-secret';
for (const [name, value] of Object.entries({
  MCP_RESOURCE_URL: 'https://brain.mcpbox.dev/mcp',
  AUTHKIT_ISSUER: 'https://navigable-desert-09-staging.authkit.app',
  WORKOS_API_KEY: 'test-placeholder',
  WORKOS_CLIENT_ID: 'test-placeholder',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY_B64: 'Y2k=',
})) {
  process.env[name] ||= value;
}
process.env.GITHUB_WEBHOOK_SECRET = SECRET;
process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/brain_test';

const { closeDb, db } = await import('../src/db/client.js');
const { migrate } = await import('../src/db/migrate.js');
const { handleGithubWebhook } = await import('../src/github/webhook.js');

const OWNER = 'hook-test';
const ids = ['hook-test/a', 'hook-test/b', 'hook-test/c', 'hook-test/d'];

/** installation 9001 covers a and b; installation 9002 covers c and d. */
async function seedBrains() {
  await db().query(`delete from brains where id like '${OWNER}/%'`);
  for (const [id, installation] of [
    ['hook-test/a', '9001'],
    ['hook-test/b', '9001'],
    ['hook-test/c', '9002'],
    ['hook-test/d', '9002'],
  ] as const) {
    await db().query(
      `insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch, installation_id)
       values ($1, 'user_hook_test', $2, $2, $3, 'main', $4)`,
      [id, OWNER, id.split('/')[1], installation],
    );
  }
}

async function remaining(): Promise<string[]> {
  const { rows } = await db().query<{ id: string }>(`select id from brains where id like '${OWNER}/%' order by id`);
  return rows.map((r) => r.id);
}

/** Sends a signed delivery through the real handler and returns what it answered. */
async function deliver(event: string, body: object, signature?: string) {
  const raw = Buffer.from(JSON.stringify(body));
  const good = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;
  const headers: Record<string, string> = { 'x-github-event': event, 'x-hub-signature-256': signature ?? good };
  const answer: { status?: number; json?: unknown } = {};
  const req = { body: raw, header: (name: string) => headers[name.toLowerCase()] } as unknown as Request;
  const res = {
    status: (code: number) => {
      answer.status = code;
      return res;
    },
    json: (value: unknown) => {
      answer.json = value;
      return res;
    },
  } as unknown as Response;
  await handleGithubWebhook(req, res);
  return answer;
}

beforeAll(async () => {
  await migrate();
});

beforeEach(seedBrains);

afterAll(async () => {
  await db().query(`delete from brains where id like '${OWNER}/%'`);
  await closeDb();
});

describe('installation webhooks', () => {
  it('removes only the repo that GitHub says was taken out of the installation', async () => {
    const answer = await deliver('installation_repositories', {
      action: 'removed',
      installation: { id: 9001 },
      repositories_removed: [{ full_name: 'hook-test/a' }],
    });
    expect(answer.status).toBe(202);
    expect(answer.json).toMatchObject({ removed: ['hook-test/a'] });
    expect(await remaining()).toEqual(['hook-test/b', 'hook-test/c', 'hook-test/d']);
  });

  it('removes every brain an uninstalled App covered, and nothing from another installation', async () => {
    const answer = await deliver('installation', { action: 'deleted', installation: { id: 9002 } });
    expect(answer.status).toBe(202);
    expect(answer.json).toMatchObject({ removed: ['hook-test/c', 'hook-test/d'] });
    expect(await remaining()).toEqual(['hook-test/a', 'hook-test/b']);
  });

  it('ignores installation events that do not remove anything', async () => {
    const answer = await deliver('installation', { action: 'created', installation: { id: 9001 } });
    expect(answer.status).toBe(202);
    expect(answer.json).toMatchObject({ removed: [] });
    expect(await remaining()).toEqual(ids);
  });

  it('refuses an unsigned or wrongly signed delivery before it reads the payload', async () => {
    const answer = await deliver('installation', { action: 'deleted', installation: { id: 9001 } }, 'sha256=00');
    expect(answer.status).toBe(401);
    expect(await remaining()).toHaveLength(4);
  });
});

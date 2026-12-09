import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accessibleBrains, githubLoginForWorkosUser } from '../src/auth/access.js';
import { listBrains, registerBrainForCaller } from '../src/tools/brains.js';

vi.mock('../src/auth/access.js', () => ({
  accessibleBrains: vi.fn(),
  githubLoginForWorkosUser: vi.fn(),
}));
vi.mock('../src/brains/register.js', () => ({
  installUrl: () => 'https://github.com/apps/example-brain/installations/new',
  registerBrain: vi.fn(),
}));

afterEach(() => vi.unstubAllEnvs());

describe('brain onboarding', () => {
  it.each([true, false])('explains an empty list without a GitHub login (hosted: %s)', async (hosted) => {
    vi.stubEnv('HOSTED_BRAINS_ENABLED', String(hosted));
    vi.mocked(accessibleBrains).mockResolvedValue([]);
    vi.mocked(githubLoginForWorkosUser).mockResolvedValue(null);

    const result = await listBrains('user_example');
    expect(result.structuredContent).toEqual({ brains: [] });
    const message = result.content[0]!.text;
    expect(message).toContain("We couldn't find a GitHub account for this sign-in, so we couldn't match any GitHub repos.");
    expect(message).toContain('If you already linked GitHub, try again in a minute.');
    expect(message).toContain('Otherwise, sign out and sign in with GitHub using the same email. Then call register_brain with owner/repo.');
    expect(message.includes('Call create_brain')).toBe(hosted);
    await expect(registerBrainForCaller('user_example', 'example/notes')).rejects.toThrow(
      /sign out and sign in with GitHub using the same email/,
    );
  });

  it('gives an App install link when the caller has a GitHub login', async () => {
    vi.stubEnv('HOSTED_BRAINS_ENABLED', 'true');
    vi.mocked(accessibleBrains).mockResolvedValue([]);
    vi.mocked(githubLoginForWorkosUser).mockResolvedValue('example');

    const result = await listBrains('user_example');
    expect(result.content[0]!.text).toContain(
      'Install the GitHub App (https://github.com/apps/example-brain/installations/new) on a markdown repo you administer. Then call register_brain with owner/repo.',
    );
    expect(result.content[0]!.text).toContain('Call create_brain');
  });

  it.each([
    { args: [] },
    { args: ['--workos-user', ''] },
    { args: ['--workos-user', '--branch', 'main'] },
  ])(
    'refuses an absent or empty CLI owner ($args)',
    ({ args }) => {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/register-brain.ts', 'example/notes', ...args], {
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^usage: pnpm register-brain <owner\/repo> --workos-user <id>/);
    },
  );
});

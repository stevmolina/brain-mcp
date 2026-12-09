/**
 * Which brains the caller can reach, as a tool and as a resource.
 *
 * Both read the same list from accessibleBrains, so GitHub stays the only
 * permission list and the two can never disagree. The tool exists because
 * Composio and many MCP clients expose only tools: an agent there never sees a
 * resource, and without this it would have to guess brain ids.
 *
 * Push access is left out on purpose. It costs one more GitHub call per brain,
 * and add_file already says so when it is refused.
 */
import { z } from 'zod';
import type { ToolRegistrar } from './registry.js';
import { accessibleBrains, githubLoginForWorkosUser } from '../auth/access.js';
import { isPokebotsPrincipal } from '../auth/pokebots.js';
import { isScopedPrincipal } from '../auth/tokens.js';
import { workosUserId, viaToken, isDelegated } from '../auth/workos.js';
import { isoDay } from '../dates.js';
import { hostedEnabled } from '../config.js';
import { installUrl, registerBrain } from '../brains/register.js';
import { ToolRefusal, handling, textResult } from './shared.js';
import type { BrainRow } from '../types.js';

export interface BrainSummary {
  id: string;
  kind?: string;
  repo: string;
  default_branch: string;
  last_indexed_commit: string | null;
  last_indexed_at: string | null;
}

export function brainSummary(brain: BrainRow): BrainSummary {
  return {
    kind: brain.kind ?? (brain.id.startsWith('hosted/') ? 'hosted' : 'github'),
    id: brain.id,
    repo: `${brain.repo_owner}/${brain.repo_name}`,
    default_branch: brain.default_branch,
    last_indexed_commit: brain.last_indexed_commit,
    last_indexed_at: isoDay(brain.last_indexed_at),
  };
}

const githubSignIn = 'If you already linked GitHub, try again in a minute. Otherwise, sign out and sign in with GitHub using the same email. Then call register_brain with owner/repo.';
const createHostedBrain = 'Call create_brain to make a hosted brain. It needs no GitHub account.';

/** The list_brains result for one caller. Exported so tests can call it without a transport. */
export async function listBrains(workosUserId: string) {
  const brains = (await accessibleBrains(workosUserId)).map(brainSummary);
  if (brains.length === 0) {
    const login = await githubLoginForWorkosUser(workosUserId);
    const steps = login
      ? [
          'You have no brains yet.',
          `Install the GitHub App (${installUrl()}) on a markdown repo you administer. Then call register_brain with owner/repo.`,
        ]
      : [
          "You have no brains yet. We couldn't find a GitHub account for this sign-in, so we couldn't match any GitHub repos.",
          githubSignIn,
        ];
    if (hostedEnabled()) steps.push(createHostedBrain);
    return textResult(steps.join('\n'), { brains });
  }
  const lines = brains.map(
    (b) => `- ${b.id}${b.repo === b.id ? '' : ` (repo ${b.repo})`}${b.last_indexed_at ? ` (indexed ${b.last_indexed_at})` : ' (not indexed yet)'}`,
  );
  return textResult(
    [`Brains you can reach (${brains.length}). Pass the id as \`brain\` to the other tools.`, ...lines].join('\n'),
    { brains },
  );
}

/**
 * The register_brain result for one caller. Only a person signed in with a
 * linked GitHub account may register: a token limited to some brains, or a bot,
 * cannot make a new one. Exported so tests can call it without a transport.
 */
export async function registerBrainForCaller(principal: string, repo: string, auth?: unknown) {
  if (isDelegated(auth as never) || viaToken(auth as never) || isScopedPrincipal(principal) || isPokebotsPrincipal(principal)) {
    throw new ToolRefusal('Only a person signed in with their own account can register a brain. Sign in to register it.');
  }
  const login = await githubLoginForWorkosUser(principal);
  if (!login) {
    throw new ToolRefusal(hostedEnabled() ? `${githubSignIn} ${createHostedBrain}` : githubSignIn);
  }
  const result = await registerBrain({ workosUserId: principal, githubLogin: login }, repo);
  return textResult(
    [
      `Registered ${result.brainId} (branch ${result.branch}, commit ${result.commit.slice(0, 7)}).`,
      `Indexed ${result.pages} pages and ${result.claims} claims. Pass \`brain\` ${result.brainId} to the other tools.`,
    ].join('\n'),
    { brain: result.brainId, branch: result.branch, commit: result.commit, pages: result.pages, claims: result.claims },
  );
}

export function registerBrainTools(server: ToolRegistrar): void {
  server.registerTool(
    'list_brains',
    {
      title: 'List your brains',
      description:
        'List the project brains you can reach and their ids (owner/repo). ' +
        'Call it first when a question touches a project, client, person or past decision and you do not know which brain holds it, then search that brain.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handling(async (_args, mcp) => listBrains(workosUserId(mcp.http?.authInfo))),
  );

  server.registerTool(
    'register_brain',
    {
      title: 'Register a brain',
      description:
        'Make a GitHub repo you administer into a brain you own, then index it once. ' +
        'The mcpbox-brain GitHub App must already be installed on the repo; if it is not, the answer gives the install link. ' +
        'Later pushes to the default branch keep it current. Call it when the user asks to add their own repo as a brain.',
      inputSchema: z.object({
        repo: z.string().describe('The repo as owner/name, for example acme/notes.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    handling(async (args, mcp) => registerBrainForCaller(workosUserId(mcp.http?.authInfo), args.repo, mcp.http?.authInfo)),
  );

  server.registerResource?.(
    'brains',
    'brain://mine',
    {
      title: 'Your brains',
      description: 'Brains this account may read, as answered by GitHub repository access. Same list as the list_brains tool.',
      mimeType: 'application/json',
    },
    async (uri, mcp) => {
      const brains = (await accessibleBrains(workosUserId(mcp.http?.authInfo))).map(brainSummary);
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(brains, null, 2) }],
      };
    },
  );
}

import { z } from 'zod';
import type { ToolRegistrar } from './registry.js';
import { workosUserId } from '../auth/workos.js';
import { isPokebotsPrincipal } from '../auth/pokebots.js';
import { isScopedPrincipal, createAccessToken, listAccessTokens, revokeAccessToken } from '../auth/tokens.js';
import { sessionsEnabled } from '../sessions/db.js';
import { uploadSessions } from '../sessions/upload.js';
import { handling, textResult, ToolRefusal } from './shared.js';

function person(principal: string): void {
  if (isScopedPrincipal(principal) || isPokebotsPrincipal(principal)) throw new ToolRefusal('Only a person signed in with their own account can manage their tokens. Sign in first.');
}

export function registerTokenTools(server: ToolRegistrar): void {
  if (!sessionsEnabled()) return;
  server.registerTool('create_my_token', {
    title: 'Create my access token',
    description: 'Create a personal access token for yourself, for hooks or the sessions CLI upload. Shown once; store it in a secret store. Call when the user asks for their own token.',
    inputSchema: z.object({ name: z.string().min(1).max(80), brains: z.array(z.string()).optional().describe('Optional allow list of brain ids. Omit for every brain you can reach.') }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); person(principal);
    const { id, token } = await createAccessToken({ workosUserId: principal, name: args.name, brains: args.brains ?? null });
    return textResult(`Created token ${id}. Store this value now; it is shown once:\n\n${token}`, { id, token });
  }));

  server.registerTool('list_my_tokens', {
    title: 'List my access tokens',
    description: 'List your own personal access tokens (names and ids only, never the secrets).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, handling(async (_args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); person(principal);
    const tokens = await listAccessTokens(principal);
    return textResult(tokens.length ? tokens.map((t) => `- ${t.id} ${t.name}${t.brains ? ` (brains: ${t.brains.join(', ')})` : ''}`).join('\n') : 'You have no access tokens.', { tokens: tokens.map((t) => ({ id: t.id, name: t.name, brains: t.brains, created_at: t.created_at })) });
  }));

  server.registerTool('revoke_my_token', {
    title: 'Revoke my access token',
    description: 'Revoke one of your own personal access tokens by id. It stops working on the next request.',
    inputSchema: z.object({ token_id: z.string() }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); person(principal);
    const mine = await listAccessTokens(principal);
    if (!mine.some((t) => t.id === args.token_id)) throw new ToolRefusal('That token is not one of yours.');
    await revokeAccessToken(args.token_id);
    return textResult(`Revoked ${args.token_id}. It stops working on the next request.`, { revoked: args.token_id });
  }));

  server.registerTool('upload_sessions', {
    title: 'Upload my chats',
    description: 'Upload your own agent chats over HTTP instead of a database login. The owner is taken from your sign-in, never from the payload. At most 50 chats per call.',
    inputSchema: z.object({ sessions: z.array(z.object({
      source: z.string(), id: z.string(), provider: z.string().optional(), machine: z.string().optional(),
      title: z.string().optional(), cwd: z.string().optional(), brain: z.string().optional(),
      started_at: z.string().optional(), updated_at: z.string().optional(),
      turns: z.array(z.object({ role: z.string(), text: z.string() })),
    })) }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo);
    if (isPokebotsPrincipal(principal)) throw new ToolRefusal('Bots cannot upload chats.');
    // A scoped token acts as its user for upload: resolve through the token row.
    const { scopeOf } = await import('../auth/tokens.js');
    const owner = isScopedPrincipal(principal) ? (await scopeOf(principal))?.workosUserId : principal;
    if (!owner) throw new ToolRefusal('Your token is no longer valid.');
    const result = await uploadSessions(owner, args.sessions);
    return textResult(`Uploaded ${result.uploaded} chats as you.`, { uploaded: result.uploaded, ids: result.ids });
  }));
}

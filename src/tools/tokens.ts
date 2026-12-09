import { z } from 'zod';
import type { ToolRegistrar } from './registry.js';
import { workosUserId, viaToken, isDelegated } from '../auth/workos.js';
import { hostedEnabled } from '../config.js';
import { isPokebotsPrincipal } from '../auth/pokebots.js';
import { isScopedPrincipal, createAccessToken, listAccessTokens, revokeAccessToken } from '../auth/tokens.js';
import { sessionsEnabled } from '../sessions/db.js';
import { uploadSessions } from '../sessions/upload.js';
import { handling, textResult, ToolRefusal } from './shared.js';

export function requireRealSignIn(principal: string, auth?: unknown): void {
  if (isDelegated(auth as never) || viaToken(auth as never) || isScopedPrincipal(principal) || isPokebotsPrincipal(principal)) throw new ToolRefusal('Only a person signed in with their own account can do this. Sign in first.');
}
function person(principal: string, auth?: unknown): void {
  if (isDelegated(auth as never) || viaToken(auth as never) || isScopedPrincipal(principal) || isPokebotsPrincipal(principal)) throw new ToolRefusal('Only a person signed in with their own account can manage their tokens. Sign in first.');
}
export function maxTokensPerUser(): number { const n = Number(process.env.MAX_TOKENS_PER_USER || '20'); return Number.isFinite(n) && n > 0 ? n : 20; }

export function registerTokenTools(server: ToolRegistrar): void {
  if (!sessionsEnabled() || !hostedEnabled()) return;
  server.registerTool('create_my_token', {
    title: 'Create my access token',
    description: 'Create a personal access token for yourself, for hooks or the sessions CLI upload. Shown once; store it in a secret store. Call when the user asks for their own token.',
    inputSchema: z.object({ name: z.string().min(1).max(80), brains: z.array(z.string()).optional().describe('Optional allow list of brain ids. Omit for every brain you can reach.') }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); person(principal, mcp.http?.authInfo);
    if ((await listAccessTokens(principal)).length >= maxTokensPerUser()) throw new ToolRefusal(`You already have ${maxTokensPerUser()} access tokens, the limit. Revoke one first.`);
    let created: { id: string; token: string };
    try { created = await createAccessToken({ workosUserId: principal, name: args.name, brains: args.brains ?? null, maxTokens: maxTokensPerUser() }); } catch (e) { if (e instanceof Error && /access tokens, the limit/.test(e.message)) throw new ToolRefusal(e.message); throw e; }
    const { id, token } = created;
    return textResult(`Created token ${id}. Store this value now; it is shown once:\n\n${token}`, { id, token });
  }));

  server.registerTool('list_my_tokens', {
    title: 'List my access tokens',
    description: 'List your own personal access tokens (names and ids only, never the secrets).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, handling(async (_args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); person(principal, mcp.http?.authInfo);
    const tokens = await listAccessTokens(principal);
    return textResult(tokens.length ? tokens.map((t) => `- ${t.id} ${t.name}${t.brains ? ` (brains: ${t.brains.join(', ')})` : ''}`).join('\n') : 'You have no access tokens.', { tokens: tokens.map((t) => ({ id: t.id, name: t.name, brains: t.brains, created_at: t.created_at })) });
  }));

  server.registerTool('revoke_my_token', {
    title: 'Revoke my access token',
    description: 'Revoke one of your own personal access tokens by id. It stops working on the next request.',
    inputSchema: z.object({ token_id: z.string() }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); person(principal, mcp.http?.authInfo);
    const mine = await listAccessTokens(principal);
    if (!mine.some((t) => t.id === args.token_id)) throw new ToolRefusal('That token is not one of yours.');
    await revokeAccessToken(args.token_id);
    return textResult(`Revoked ${args.token_id}. It stops working on the next request.`, { revoked: args.token_id });
  }));

  server.registerTool('upload_sessions', {
    title: 'Upload my chats',
    description: 'Upload your own agent chats over HTTP instead of a database login. The owner is taken from your sign-in, never from the payload. At most 50 chats per call.',
    inputSchema: z.object({ sessions: z.array(z.object({
      source: z.string().max(64), id: z.string().max(256), provider: z.string().max(64).optional(), machine: z.string().max(128).optional(),
      title: z.string().max(500).optional(), cwd: z.string().max(1000).optional(), brain: z.string().max(200).optional(),
      started_at: z.string().optional(), updated_at: z.string().optional(),
      turns: z.array(z.object({ role: z.string(), text: z.string() })),
    })) }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo);
    if (isPokebotsPrincipal(principal)) throw new ToolRefusal('Bots cannot upload chats.');
    if (isScopedPrincipal(principal)) throw new ToolRefusal('A scoped token owns no chats and cannot upload chats. Use your own sign-in or an unscoped token.');
    const result = await uploadSessions(principal, args.sessions);
    return textResult(`Uploaded ${result.uploaded} chats as you.`, { uploaded: result.uploaded, ids: result.ids });
  }));
}

import { z } from 'zod';
import type { ToolRegistrar } from './registry.js';
import { requireBrain, requireBrainOwner } from '../auth/access.js';
import { workosUserId, viaToken, isDelegated } from '../auth/workos.js';
import { isPokebotsPrincipal } from '../auth/pokebots.js';
import { isScopedPrincipal } from '../auth/tokens.js';
import { hostedEnabled } from '../config.js';
import { createHostedBrain } from '../hosted/create.js';
import { inviteMember, listInvites, listMembers, removeMember, revokeInvite, setRole } from '../hosted/members.js';
import { brainArg, handling, textResult, ToolRefusal } from './shared.js';

function guardPerson(principal: string, auth?: unknown): void {
  if (isDelegated(auth as never) || viaToken(auth as never) || isScopedPrincipal(principal) || isPokebotsPrincipal(principal)) throw new ToolRefusal('Only a person signed in with their own account can do this. Sign in first.');
  if (!hostedEnabled()) throw new ToolRefusal('Hosted brains are not enabled on this server.');
}
export async function createBrainForCallerAuth(principal: string, auth: unknown, name: string, title?: string) {
  guardPerson(principal, auth);
  const result = await createHostedBrain(principal, name, title);
  return textResult(`Created hosted brain ${result.brain.id}. Indexed ${result.pages} pages and ${result.claims} claims. Pass brain ${result.brain.id} to the other tools.`, { brain: result.brain.id, commit: result.commit, pages: result.pages, claims: result.claims });
}

export async function createBrainForCaller(principal: string, name: string, title?: string, auth?: unknown) {
  guardPerson(principal, auth);
  const result = await createHostedBrain(principal, name, title);
  return textResult(`Created hosted brain ${result.brain.id}. Indexed ${result.pages} pages and ${result.claims} claims. Pass brain ${result.brain.id} to the other tools.`, { brain: result.brain.id, commit: result.commit, pages: result.pages, claims: result.claims });
}

export function registerHostedTools(server: ToolRegistrar): void {
  if (!hostedEnabled()) return;
  server.registerTool('create_brain', {
    title: 'Create a hosted brain',
    description: 'Create a new hosted brain (no GitHub needed) that you own, with a starter page, then index it. Call when the user asks to start a new brain and has no repo.',
    inputSchema: z.object({ name: z.string().describe('Short name: lowercase letters, digits or dashes, for example field-notes.'), title: z.string().optional().describe('Display title. Defaults to the name.') }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => createBrainForCaller(workosUserId(mcp.http?.authInfo), args.name, args.title, mcp.http?.authInfo)));

  server.registerTool('invite_member', {
    title: 'Invite a member to a hosted brain',
    description: 'Invite a person by email to a hosted brain you own, as editor or viewer. They get access only after signing in with that verified email. Call when the owner asks to share a hosted brain.',
    inputSchema: z.object({ brain: brainArg, email: z.string(), role: z.enum(['editor', 'viewer']).default('viewer') }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); guardPerson(principal, mcp.http?.authInfo);
    const brain = await requireBrainOwner(principal, args.brain);
    const invite = await inviteMember(brain.id, principal, args.email, args.role);
    return textResult(`Invited ${invite.email} as ${invite.role} to ${brain.id}. They can read it after signing in with that verified email.`, { brain: brain.id, invite: { id: invite.id, email: invite.email, role: invite.role, expires_at: invite.expires_at } });
  }));

  server.registerTool('list_members', {
    title: 'List hosted brain members',
    description: 'List members and pending invites of a hosted brain you can read. Owners see invites too.',
    inputSchema: z.object({ brain: brainArg }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); if (!hostedEnabled()) throw new ToolRefusal('Hosted brains are not enabled on this server.');
    const brain = await requireBrain(principal, args.brain);
    const members = await listMembers(brain.id);
    const { hostedRole } = await import('../auth/access.js');
    const isOwner = brain.owner_workos_user_id === principal || (await hostedRole(brain, principal)) === 'owner';
    const invites = isOwner ? await listInvites(brain.id) : [];
    const safeMembers = members.map((m) => ({ user_id: m.user_id, email: m.email, role: m.role }));
    const lines = [...safeMembers.map((m) => `- ${m.email ?? m.user_id} (${m.role})`), ...invites.map((i) => `- ${i.email} (invited as ${i.role}, pending)`)];
    return textResult([`Members of ${brain.id} (${members.length}):`, ...lines].join('\n'), { brain: brain.id, members: safeMembers, invites });
  }));

  server.registerTool('change_member_role', {
    title: 'Change a hosted brain member role',
    description: 'Change a member of a hosted brain you own between editor and viewer.',
    inputSchema: z.object({ brain: brainArg, user_id: z.string(), role: z.enum(['editor', 'viewer']) }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); guardPerson(principal, mcp.http?.authInfo);
    const brain = await requireBrainOwner(principal, args.brain);
    await setRole(brain.id, args.user_id, args.role);
    return textResult(`Changed ${args.user_id} to ${args.role} in ${brain.id}. It takes effect on their next request.`, { brain: brain.id, user_id: args.user_id, role: args.role });
  }));

  server.registerTool('remove_member', {
    title: 'Remove a hosted brain member',
    description: 'Remove a member from a hosted brain you own. They lose access on their next request.',
    inputSchema: z.object({ brain: brainArg, user_id: z.string().optional(), invite_id: z.string().optional() }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, handling(async (args, mcp) => {
    const principal = workosUserId(mcp.http?.authInfo); guardPerson(principal, mcp.http?.authInfo);
    const brain = await requireBrainOwner(principal, args.brain);
    if (args.invite_id) { await revokeInvite(brain.id, args.invite_id); return textResult(`Revoked invite ${args.invite_id} in ${brain.id}.`, { brain: brain.id, revoked_invite: args.invite_id }); }
    if (!args.user_id) throw new ToolRefusal('Give user_id or invite_id.');
    await removeMember(brain.id, args.user_id);
    return textResult(`Removed ${args.user_id} from ${brain.id}. They lose access on their next request.`, { brain: brain.id, removed: args.user_id });
  }));
}

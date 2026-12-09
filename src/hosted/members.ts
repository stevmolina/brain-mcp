/**
 * Hosted brain membership. Not derived from git, so it lives in the brain
 * database in its own tables and is backed up (see scripts/backup-hosted.ts).
 * Removal is a delete, so it takes effect on the next request (no cache here).
 */
import { randomBytes } from 'node:crypto';
import { db } from '../db/client.js';
import { ToolRefusal } from '../tools/shared.js';
import { loadHostedConfig } from '../config.js';

export type Role = 'owner' | 'editor' | 'viewer';

export interface MemberRow { brain_id: string; user_id: string; email: string | null; role: Role; created_at: Date }
export interface InviteRow { id: string; brain_id: string; email: string; role: string; invited_by: string; expires_at: Date; created_at: Date }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 320) throw new ToolRefusal('Give a valid email address.');
  return email;
}

export async function roleOf(brainId: string, userId: string): Promise<Role | null> {
  const { rows } = await db().query<{ role: Role }>('select role from brain_members where brain_id = $1 and user_id = $2', [brainId, userId]);
  return rows[0]?.role ?? null;
}

export async function listMembers(brainId: string): Promise<MemberRow[]> {
  const { rows } = await db().query<MemberRow>('select * from brain_members where brain_id = $1 order by created_at', [brainId]);
  return rows;
}

export async function listInvites(brainId: string): Promise<InviteRow[]> {
  const { rows } = await db().query<InviteRow>('select * from brain_invites where brain_id = $1 and expires_at > now() order by created_at', [brainId]);
  return rows;
}

/** Materializes a pending invite for a verified email. Returns the role granted, or null. */
export async function acceptInvitesFor(userId: string, verifiedEmail: string | null): Promise<void> {
  if (!verifiedEmail) return;
  const email = verifiedEmail.toLowerCase();
  const { rows } = await db().query<InviteRow>('select * from brain_invites where lower(email) = $1 and expires_at > now()', [email]);
  for (const invite of rows) {
    const config = loadHostedConfig();
    if (config) {
      const { rows: count } = await db().query<{ n: string }>('select count(*) as n from brain_members where brain_id = $1', [invite.brain_id]);
      if (Number(count[0]!.n) >= config.maxMembersPerBrain) continue;
    }
    await db().query('insert into brain_members (brain_id, user_id, email, role) values ($1,$2,$3,$4) on conflict (brain_id, user_id) do nothing', [invite.brain_id, userId, email, invite.role]);
    await db().query('delete from brain_invites where id = $1', [invite.id]);
  }
}

export async function inviteMember(brainId: string, invitedBy: string, emailRaw: string, role: 'editor' | 'viewer'): Promise<InviteRow> {
  const email = normalizeEmail(emailRaw);
  const config = loadHostedConfig();
  if (config) {
    const { rows } = await db().query<{ n: string }>('select (select count(*) from brain_members where brain_id=$1) + (select count(*) from brain_invites where brain_id=$1) as n', [brainId]);
    if (Number(rows[0]!.n) >= config.maxMembersPerBrain) throw new ToolRefusal(`This brain already has ${config.maxMembersPerBrain} members and invites, the limit.`);
  }
  const id = `inv_${randomBytes(9).toString('hex')}`;
  const { rows } = await db().query<InviteRow>(
    `insert into brain_invites (id, brain_id, email, role, invited_by, expires_at) values ($1,$2,$3,$4,$5, now() + interval '30 days') returning *`,
    [id, brainId, email, role, invitedBy],
  );
  return rows[0]!;
}

export async function setRole(brainId: string, userId: string, role: 'editor' | 'viewer'): Promise<boolean> {
  const current = await roleOf(brainId, userId);
  if (!current) throw new ToolRefusal('That person is not a member of this brain.');
  if (current === 'owner') throw new ToolRefusal('The owner role cannot be changed here.');
  const { rowCount } = await db().query('update brain_members set role = $1 where brain_id = $2 and user_id = $3', [role, brainId, userId]);
  return (rowCount ?? 0) > 0;
}

export async function removeMember(brainId: string, userId: string): Promise<boolean> {
  const current = await roleOf(brainId, userId);
  if (!current) throw new ToolRefusal('That person is not a member of this brain.');
  if (current === 'owner') throw new ToolRefusal('The owner cannot be removed.');
  const { rowCount } = await db().query('delete from brain_members where brain_id = $1 and user_id = $2', [brainId, userId]);
  return (rowCount ?? 0) > 0;
}

export async function revokeInvite(brainId: string, inviteId: string): Promise<boolean> {
  const { rowCount } = await db().query('delete from brain_invites where brain_id = $1 and id = $2', [brainId, inviteId]);
  return (rowCount ?? 0) > 0;
}

export async function addOwner(brainId: string, userId: string, email: string | null): Promise<void> {
  await db().query('insert into brain_members (brain_id, user_id, email, role) values ($1,$2,$3,$4) on conflict (brain_id, user_id) do update set role = excluded.role', [brainId, userId, email, 'owner']);
}

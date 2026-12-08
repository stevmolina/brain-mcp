-- Hosted brains: bare git repos on our disk, members in our database.
-- The brains row gains a kind. Hosted rows have no GitHub installation.
-- Membership and invites are NOT derived from git, so they live in their
-- own tables and are covered by the backup job (scripts/backup-hosted.ts).
-- Dropping claims/pages/sources and rebuilding from git never touches them.

alter table brains add column if not exists kind text not null default 'github';
alter table brains add column if not exists hosted_slug text;
create index if not exists brains_kind on brains (kind);

create table if not exists brain_members (
  brain_id text not null references brains (id) on delete cascade,
  user_id text not null,
  email text,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (brain_id, user_id)
);
create index if not exists brain_members_user on brain_members (user_id);
create index if not exists brain_members_email on brain_members (lower(email)) where email is not null;

create table if not exists brain_invites (
  id text primary key,
  brain_id text not null references brains (id) on delete cascade,
  email text not null,
  role text not null check (role in ('editor', 'viewer')),
  invited_by text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists brain_invites_brain on brain_invites (brain_id);
create index if not exists brain_invites_email on brain_invites (lower(email));

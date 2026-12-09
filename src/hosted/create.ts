import { db } from '../db/client.js';
import { loadHostedConfig } from '../config.js';
import { ToolRefusal } from '../tools/shared.js';
import { createHostedRepo, removeHostedRepo, validateSlug, hostedBrainId } from './store.js';
import { withTransaction } from '../db/client.js';
import { addOwner } from './members.js';
import { indexBrainAtCommit } from '../indexer/sync.js';
import { verifiedEmailOf } from '../auth/identity.js';
import type { BrainRow } from '../types.js';

export async function createHostedBrain(ownerUserId: string, nameRaw: string, titleRaw?: string): Promise<{ brain: BrainRow; commit: string; pages: number; claims: number }> {
  const config = loadHostedConfig();
  if (!config) throw new ToolRefusal('Hosted brains are not enabled on this server.');
  const slug = validateSlug(nameRaw);
  const brainId = hostedBrainId(slug);
  const title = (titleRaw?.trim() || slug).slice(0, 120);
  // Hold both advisory locks through the row insert, so the count check and
  // the insert are one atomic step. The repo is created only after this
  // transaction wins the row, so a failed insert never leaves a repo behind
  // and cleanup never deletes another create's repo.
  const brain = await withTransaction(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`hosted-create:${ownerUserId}`]);
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`hosted-create-brain:${brainId}`]);
    const { rows: mine } = await client.query<{ n: string }>("select count(*) as n from brains where owner_workos_user_id = $1 and kind = 'hosted'", [ownerUserId]);
    if (Number(mine[0]!.n) >= config.maxBrainsPerUser) throw new ToolRefusal(`You already have ${config.maxBrainsPerUser} hosted brains, the limit for one account.`);
    const existing = await client.query('select 1 from brains where id = $1', [brainId]);
    if (existing.rowCount) throw new ToolRefusal(`A hosted brain named ${slug} already exists. Pick another name.`);
    const { rows } = await client.query<BrainRow>(
      `insert into brains (id, owner_workos_user_id, owner_github_login, repo_owner, repo_name, default_branch, installation_id, kind, hosted_slug, profile)
       values ($1,$2,'',$3,$4,'main',null,'hosted',$5,'{}'::jsonb) returning *`,
      [brainId, ownerUserId, 'hosted', slug, slug],
    );
    return rows[0]!;
  });
  let commit: string;
  try {
    ({ commit } = await createHostedRepo(slug, title));
  } catch (error) {
    await db().query('delete from brains where id = $1', [brainId]).catch(() => undefined);
    throw error;
  }
  const email = await verifiedEmailOf(ownerUserId).catch(() => null);
  try {
    await addOwner(brainId, ownerUserId, email);
    const result = await indexBrainAtCommit(brain, commit);
    return { brain, commit, pages: result.pages, claims: result.claims };
  } catch (error) {
    await db().query('delete from brains where id = $1', [brainId]).catch(() => undefined);
    await removeHostedRepo(slug);
    throw error;
  }
}

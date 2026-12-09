/**
 * Removing brains when GitHub says the App was taken away. The repo is already
 * out of reach, so nothing is revoked here: the derived rows go, the access
 * cache is dropped, and the brain's private files in R2 stay (add-only storage
 * is never deleted by a webhook).
 */
import { db } from '../db/client.js';
import { clearAccessCaches } from '../auth/access.js';
import type { BrainRow } from '../types.js';

export interface RemovedRepo {
  owner: string;
  name: string;
}

/**
 * Deletes the brains an installation covers. With `repos`, only those repos;
 * without it, every brain that installation covers. Returns the ids removed.
 */
export async function removeBrainsForInstallation(installationId: string, repos?: RemovedRepo[]): Promise<string[]> {
  const { rows } = await db().query<BrainRow>("select * from brains where installation_id = $1 and kind = 'github' order by id", [installationId]);
  const removed: string[] = [];
  for (const brain of rows) {
    if (repos && !repos.some((r) => r.owner.toLowerCase() === brain.repo_owner.toLowerCase() && r.name.toLowerCase() === brain.repo_name.toLowerCase())) {
      continue;
    }
    await db().query('delete from brains where id = $1', [brain.id]);
    clearAccessCaches(brain.id);
    removed.push(brain.id);
  }
  return removed;
}

/**
 * Storage interface between tools and where a brain's git repo lives.
 * GitHub brains read and write through the GitHub API; hosted brains use a
 * bare repo on local disk. Indexing, search and history only see this shape.
 */
import type { BrainRow } from '../types.js';
import type { RepoFile, PageCommit } from './repo.js';
import { isHostedBrainId } from '../config.js';
import { installationOctokit } from './app.js';
import { fetchRepoFiles, lastCommitPerPath, resolveCommit } from './repo.js';
import { readHostedFiles, hostedPageDates, slugOfBrainId, hostedHead } from '../hosted/store.js';

export interface BrainStore {
  kind: 'github' | 'hosted';
  headCommit(brain: BrainRow): Promise<string>;
  filesAt(brain: BrainRow, commit: string): Promise<Map<string, RepoFile>>;
  pageDates(brain: BrainRow, commit: string, paths: string[]): Promise<Map<string, PageCommit>>;
}

export function isHosted(brain: Pick<BrainRow, 'id' | 'kind'>): boolean {
  return brain.kind === 'hosted' || isHostedBrainId(brain.id);
}

export function storeFor(brain: BrainRow): BrainStore {
  if (isHosted(brain)) {
    const slug = brain.hosted_slug ?? slugOfBrainId(brain.id);
    return {
      kind: 'hosted',
      async headCommit() { return hostedHead(slug); },
      async filesAt(_b, commit) { return readHostedFiles(slug, commit); },
      async pageDates(_b, commit, paths) { return hostedPageDates(slug, commit, paths); },
    };
  }
  return {
    kind: 'github',
    async headCommit(b) {
      if (!b.installation_id) throw new Error(`Brain ${b.id} has no GitHub App installation; cannot index.`);
      const octokit = await installationOctokit(b.installation_id);
      return resolveCommit(octokit, b.repo_owner, b.repo_name, b.default_branch);
    },
    async filesAt(b, commit) {
      if (!b.installation_id) throw new Error(`Brain ${b.id} has no GitHub App installation; cannot index.`);
      const octokit = await installationOctokit(b.installation_id);
      return fetchRepoFiles(octokit, b.repo_owner, b.repo_name, commit);
    },
    async pageDates(b, commit, paths) {
      if (!b.installation_id) return new Map();
      const octokit = await installationOctokit(b.installation_id);
      return lastCommitPerPath(octokit, b.repo_owner, b.repo_name, commit, paths);
    },
  };
}

import { z } from 'zod';
import { isoDay } from '../dates.js';
import type { BrainRow, ClaimRow, ClaimView } from '../types.js';
import type { ClaimHit } from '../search/claims.js';

/**
 * Every returned claim carries where it came from, when it was verified, and its
 * authority. This is the only place a claim row becomes a tool result, so there
 * is no path by which a bare sentence reaches a caller.
 */
export function toClaimView(brain: Pick<BrainRow, 'id' | 'repo_owner' | 'repo_name'>, row: ClaimRow): ClaimView {
  const hit = row as ClaimRow & Partial<ClaimHit>;
  return {
    id: row.id,
    brain: brain.id,
    text: row.text,
    page: row.page_path,
    line: row.line,
    heading: row.heading,
    authority: row.authority,
    verified_at: isoDay(row.verified_at),
    commit: row.commit_sha,
    superseded_by: row.superseded_by,
    // Page paths carry spaces and other characters GitHub needs percent-encoded,
    // and the link is the whole point of returning provenance.
    url: brain.id.startsWith('hosted/')
      ? `brain://${brain.id}/${row.page_path.split('/').map(encodeURIComponent).join('/')}#L${row.line}`
      : `https://github.com/${brain.repo_owner}/${brain.repo_name}/blob/${row.commit_sha}/` +
        `${row.page_path.split('/').map(encodeURIComponent).join('/')}#L${row.line}`,
    ...(hit.match
      ? {
          match: hit.match,
          coverage: `${hit.covered}/${hit.terms}`,
          page_updated_at: isoDay(hit.page_updated_at ?? null),
        }
      : {}),
  };
}

export function renderClaimLine(view: ClaimView): string {
  const authority = view.authority ? `authority: ${view.authority}` : 'durable';
  const verified = view.verified_at ? `, verified ${view.verified_at}` : '';
  const page = !view.verified_at && view.page_updated_at ? `, page updated ${view.page_updated_at}` : '';
  const superseded = view.superseded_by ? `, SUPERSEDED by ${view.superseded_by.slice(0, 12)}` : '';
  const match = view.match === 'any_words' ? ` {some words: ${view.coverage}}` : '';
  return `- ${view.text}\n  ${view.page}:${view.line} (${authority}${verified}${page}${superseded}) [${view.id.slice(0, 12)}]${match}`;
}

export function textResult(text: string, structured?: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(structured ? { structuredContent: structured } : {}),
  };
}

export function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true as const,
  };
}

/**
 * Wraps a tool handler so an authorization refusal comes back as a tool error
 * the caller can read and act on, rather than as a transport failure. A caller
 * who named the wrong brain, or who has more than one, needs to be told which,
 * not handed a 500.
 */
export function handling<A, C, R>(
  handler: (args: A, ctx: C) => Promise<R>,
): ((args: A, ctx: C) => Promise<R | ReturnType<typeof errorResult>>) & { domainHandler: typeof handler } {
  const wrapped = async (args: A, ctx: C) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      if (error instanceof ToolRefusal) return errorResult(error.message);
      throw error;
    }
  };
  return Object.assign(wrapped, { domainHandler: handler });
}

/** A refusal the caller should see verbatim: no brain, wrong brain, refused write. */
export class ToolRefusal extends Error {}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * The `brain` argument every brain-scoped tool takes. Its description is part of
 * what a tools-only client (Composio, for one) shows the model, so it says where
 * ids come from.
 */
export const brainArg = z
  .string()
  .optional()
  .describe('Brain id, e.g. "owner/repo". Call list_brains to see your ids. Omit only when you have exactly one brain.');

/**
 * Small data and helpers that steer `context` toward the right brain and
 * widen a question with other names for the same thing. No private facts:
 * only machine, tool and product names that are already public.
 */
import type { BrainRow } from '../types.js';

/** Groups of names for one thing. A question that uses one also searches the others. */
export const ALIAS_GROUPS: string[][] = [
  ['gemini', 'antigravity'],
  ['openbots', 'pokebots'],
  ['onpaice vps', 'onpaice-dev'],
  ['empiq', 'empiq-pm', 'empirical'],
  ['steven-inbox', 'resorsi work slack'],
];

/** A brain whose name is one of these is an org-wide brain: its index is skipped unless the question names it. */
export const ORG_BRAIN_WORDS = ['resorsi'];

/** Words that ask about the live state of something, and where to look. */
const LIVE_CHECKS: Array<[RegExp, string]> = [
  [/\b(installed|install)\b/i, 'the machine itself (launchctl or ps on the Mac, docker ps on a server)'],
  [/\b(running|runs)\b/i, 'the machine itself (ps, launchctl or docker ps)'],
  [/\b(deployed|deploy|deployment)\b/i, 'the deployed URL or the host (docker ps, the app dashboard)'],
  [/\bon (a|the|my) (device|phone|iphone|ipad)\b/i, 'the device itself'],
  // What a person said or decided changes in chat and mail, not in the brain.
  [
    /\b(confirmed|replied|answered|happened|agreed|approved|arrived|signed)\b[^.?\n]*\b(yet|already)\b|\b(yet|already)\b[^.?\n]*\b(confirmed|replied|happened|agreed|approved)\b|\bhas it (happened|been confirmed)\b|\b(next|upcoming) (demo|call|meeting|weekly|review)\b/i,
    'Slack, mail and the call notes (a newer message beats the brain)',
  ],
  // State words: whether a thing works now is only known by asking it.
  [
    /\b(working|broken|healthy|reachable|alive|expires?|expired|lapsed|saving|indexed|failing|fails)\b|\b(right now|at the moment|currently)\b/i,
    'the system itself (its log, launchctl, docker ps, curl or ssh)',
  ],
];

export function liveCheckLine(question: string): string | null {
  // A mixed question ("when is the next demo, and is the sync job working?") needs both places.
  const hits = LIVE_CHECKS.filter(([re]) => re.test(question)).slice(0, 2);
  if (!hits.length) return null;
  return `Check live: ${hits.map((h) => h[1]).join('; and ')}. A line here says where to look, the live system says what is true.`;
}

/** The question plus the other names of anything in it, or null when nothing was added. */
export function expandQuestion(question: string): string | null {
  const lower = ` ${question.toLowerCase()} `;
  const extra: string[] = [];
  for (const group of ALIAS_GROUPS) {
    if (!group.some((name) => lower.includes(name))) continue;
    for (const name of group) if (!lower.includes(name)) extra.push(name);
  }
  return extra.length ? `${question} ${extra.join(' ')}` : null;
}

export type BrainHint = { kind: 'client'; name: string } | { kind: 'brain'; id: string } | { kind: 'personal' } | null;

/**
 * Which brain a working folder or repo points at. A folder under
 * `engagements/<client>` is that client's brain; `repo` as `owner/name` is
 * that brain; any other folder (the agents setup, personal projects, the bare
 * Resorsi folder) is the owner's personal brain.
 */
export function brainHint(cwd?: string, repo?: string): BrainHint {
  const r = repo?.trim();
  if (r) {
    if (r.includes('/')) return { kind: 'brain', id: r.toLowerCase() };
    return { kind: 'client', name: r.toLowerCase() };
  }
  const path = cwd?.trim();
  if (!path) return null;
  const match = /(?:^|\/)engagements\/([^/]+)/.exec(path);
  if (match) return { kind: 'client', name: match[1]!.toLowerCase() };
  return { kind: 'personal' };
}

export function isOrgBrain(brain: BrainRow): boolean {
  const repo = brain.repo_name.toLowerCase();
  return ORG_BRAIN_WORDS.some((w) => repo.includes(w));
}

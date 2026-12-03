/**
 * `context`: everything an agent should know before answering one question,
 * in one call and within a character budget. It walks four levels and stops
 * when the budget is spent or a level answers the question:
 *
 *   1. me card   the caller's own personal page (profile `meCard`)
 *   2. index     the target brain's map page (profile `indexPage`)
 *   3. claims    two-tier search over the target brains
 *   4. chats     the caller's own chats filed under those brains
 *
 * Every line carries a date, so the reader can tell old from new.
 *
 * Brains come only from requireBrain (an explicit `brain`) or accessibleBrains
 * (everything else), so this module never widens what a caller can read.
 */
import { accessibleBrains, githubLoginForWorkosUser, isBrainOwner, requireBrain } from '../auth/access.js';
import { resolveProfile } from '../profiles/index.js';
import { searchClaims, type ClaimHit } from '../search/claims.js';
import { interleave, topicSegments } from '../search/segments.js';
import { sessionsEnabled } from '../sessions/db.js';
import { sessionsForQuestion, type ChatSearchInfo, type SessionSummary } from '../sessions/store.js';
import { toClaimView } from '../tools/shared.js';
import type { BrainRow, ClaimView } from '../types.js';
import { brainHint, expandQuestion, isOrgBrain, liveCheckLine, type BrainHint } from './hints.js';
import { readBrainPage, type BrainPage, type PageReader } from './pages.js';

export const CONTEXT_HEADER =
  'Newest dated fact wins. If Slack, mail, a call or a file is newer than a line here, it wins; write it back to the brain.';

export interface ContextInput {
  question: string;
  brain?: string;
  cwd?: string;
  /** The repo the agent works in: `owner/name` or a client or project name. */
  repo?: string;
  budget?: number;
  depth?: number;
}

export interface ContextPage extends BrainPage {
  brain: string;
  truncated: boolean;
}

export interface ContextResult {
  question: string;
  header: string;
  brains: string[];
  brain_choice: 'explicit' | 'cwd' | 'alias' | 'search' | 'none';
  budget: number;
  used: number;
  depth: number;
  /** The last level that ran, and why the walk stopped there. */
  stopped_at: number;
  stopped_because: 'depth' | 'budget' | 'answered' | 'done';
  me: ContextPage | null;
  index: ContextPage[];
  claims: ClaimView[];
  sessions: SessionSummary[];
  /** Wall time of the whole call, in ms (also logged, and reported by eval:context). */
  ms: number;
  /**
   * Steps that ran in a weaker form than intended, never silently:
   * `meaning_not_loaded` (the model was not ready, chats ranked by keywords alone),
   * `meaning_off`, `chats_legacy` (chat index not ready), `chats_timeout`,
   * `chats_failed`, `chats_partial` (some topic searches failed, the rest were fused). Empty on a healthy call.
   */
  degraded: string[];
  /** The whole result as one block of text, what an agent or a hook injects. */
  text: string;
}

export interface ContextDeps {
  readPage?: PageReader;
}

const DEFAULT_BUDGET = 6000;
/** The most a me card or an index may take when claims matched (at least a tenth of the budget). */
const PAGE_CAP = 1200;
/** The me card is a few lines: it names the person, the brands and the clients. */
const ME_CARD_CAP = 700;
/** Repo names too generic to pick a brain from a question by themselves. */
const GENERIC_NAMES = new Set(['brain', 'brains', 'knowledge', 'notes', 'wiki', 'docs', 'memory']);

export async function buildContext(userId: string, input: ContextInput, deps: ContextDeps = {}): Promise<ContextResult> {
  const started = performance.now();
  const result = await buildContextInner(userId, input, deps);
  const ms = Math.round(performance.now() - started);
  const out = { ...result, ms };
  console.log(JSON.stringify({ level: 'info', at: 'context', ms, brains: out.brains.length, used: out.used, stopped_at: out.stopped_at, degraded: out.degraded }));
  return out;
}

async function buildContextInner(userId: string, input: ContextInput, deps: ContextDeps): Promise<Omit<ContextResult, 'ms'>> {
  const readPage = deps.readPage ?? readBrainPage;
  const question = input.question.trim();
  const budget = Math.max(1000, Math.min(input.budget ?? DEFAULT_BUDGET, 40_000));
  const depth = Math.max(1, Math.min(input.depth ?? 4, 4));
  const explicitDepth = input.depth !== undefined;

  const reachable = input.brain ? null : await accessibleBrains(userId);
  const { brains, how } = input.brain
    ? { brains: [await requireBrain(userId, input.brain)], how: 'explicit' as const }
    : await chooseBrains(reachable!, question, input.cwd, input.repo, async () => personalBrain(userId, reachable!));
  const cwdFirst = how === 'cwd';

  const shown = question.length > 200 ? `${question.slice(0, 200)}...` : question;
  const parts: string[] = [`# Context for: ${shown}`, CONTEXT_HEADER];
  let used = parts.join('\n').length;
  const room = () => budget - used;
  // The me card and the index describe the setting; claims and chats are the
  // answer. Answers come first in the text, so a reader (and a cut-off) sees them
  // before the setting. `CONTEXT_ORDER=pages-first` restores the old order.
  const pagesFirst = process.env.CONTEXT_ORDER === 'pages-first';
  const pageParts: string[] = [];
  const add = (block: string) => {
    (pagesFirst ? parts : pageParts).push(block);
    used += block.length + 1;
  };

  const degraded: string[] = [];
  const result: Omit<ContextResult, 'text' | 'used' | 'ms'> = {
    question,
    header: CONTEXT_HEADER,
    brains: brains.map((b) => b.id),
    brain_choice: how,
    budget,
    depth,
    stopped_at: 0,
    stopped_because: 'done',
    me: null,
    index: [],
    claims: [],
    sessions: [],
    degraded,
  };
  const brainsLine = brains.length ? `Brains: ${brains.map((b) => b.id).join(', ')} (chosen by ${how}).` : 'Brains: none matched this question.';
  parts.push(brainsLine);
  used += brainsLine.length + 1;

  // Claims are searched before the long pages are cut, so a page only gives
  // up room when claims matched. A match is worth more than the first screen
  // of a me card or an index; with no match, the pages are all there is.
  // The whole question first. A brain's own name picked the brain and client
  // claims rarely repeat it, which can push them under the coverage floor, so
  // when that finds little, the question without the name fills the rest.
  const ids = brains.map((b) => b.id);
  const registers = brains.flatMap((b) => resolveProfile(b.profile).registerPages.map((path) => ({ brainId: b.id, path })));
  const hits: ClaimHit[] = [];
  const stripped = withoutNames(question, brains);
  // A long question with several topics is also searched one topic at a time.
  const topics = topicSegments(stripped || question);
  if (depth >= 3) {
    const whole = await searchClaims(ids, question, { limit: 20, registers });
    if (topics.length >= 2) {
      // A two-word topic must match both words: one of two ("workshop") is a different subject.
      const perTopic = (await Promise.all(topics.map((t) => searchClaims(ids, t, { limit: 8, registers }))))
        .map((list) => list.filter((h) => h.match === 'all_words' || h.terms > 2 || h.covered >= h.terms));
      // Exact whole-question matches first, then one hit from each topic in turn,
      // then the weak whole-question rows.
      const merged = interleave(
        [whole.filter((h) => h.match === 'all_words')],
        (h) => h.id,
      ).concat(interleave(perTopic, (h) => h.id), whole.filter((h) => h.match !== 'all_words'));
      const seenIds = new Set<string>();
      for (const h of merged) {
        if (!seenIds.has(h.id) && hits.length < 25) {
          seenIds.add(h.id);
          hits.push(h);
        }
      }
    } else {
      hits.push(...whole);
    }
    if (hits.length < 10 && stripped && stripped !== question) {
      const seen = new Set(hits.map((h) => h.id));
      for (const hit of await searchClaims(ids, stripped, { limit: 20 - hits.length, registers })) {
        if (!seen.has(hit.id)) hits.push(hit);
      }
    }
  }
  // Other names for the same thing (Gemini is Antigravity) find rows the question's own words miss.
  const expanded = depth >= 3 ? expandQuestion(question) : null;
  if (expanded) {
    const seen = new Set(hits.map((h) => h.id));
    for (const hit of await searchClaims(ids, expanded, { limit: 20, registers })) {
      if (!seen.has(hit.id) && hits.length < 25) hits.push(hit);
    }
  }
  // A long question that a claim shares only a few words with is noise: three
  // words of fourteen ("account", "invoice", "open") say nothing about the topic.
  // Dropped (CONTEXT_MIN_COVER, 0 turns it off), so a question about something
  // the brain does not hold says so. A cut on the rarity-weighted share scored lower.
  const minCover = Number(process.env.CONTEXT_MIN_COVER ?? '0.4');
  const weak = (h: ClaimHit) => h.match === 'any_words' && h.terms >= 6 && h.covered / h.terms < minCover;
  for (let i = hits.length - 1; i >= 0; i--) if (weak(hits[i]!)) hits.splice(i, 1);
  const pageCap = hits.length ? Math.max(PAGE_CAP, Math.floor(budget * 0.1)) : Infinity;

  // Level 1: the caller's own me card, from a personal brain they own. Kept
  // to a few lines: who Steven is rarely answers the question.
  result.stopped_at = 1;
  const addMe = async () => {
    const personal = await personalBrain(userId, reachable ?? (await accessibleBrains(userId)));
    if (!personal) return;
    const page = await readPage(personal, resolveProfile(personal.profile).meCard!).catch(() => null);
    if (!page) return;
    const head = `\n## Me card (${personal.id} ${page.path}, updated ${page.updated_at ?? 'undated'})\n`;
    const trimmed = trimPage(page.text, Math.min(ME_CARD_CAP, Math.floor(budget * 0.25), pageCap, room()) - head.length - 1);
    if (!trimmed.text) return;
    result.me = { ...page, brain: personal.id, text: trimmed.text, truncated: trimmed.truncated };
    add(head + trimmed.text);
  };
  // Level 2: each target brain's index page. The brain the folder points at
  // goes first and gets the larger share.
  const addIndex = async (brain: BrainRow, share: number) => {
    // The org-wide brain's index is noise unless the question is about it.
    if (isOrgBrain(brain) && !mentions(` ${question.toLowerCase()} `, brain.repo_name.toLowerCase().split('-')[0]!)) return;
    const path = resolveProfile(brain.profile).indexPage;
    const page = await readPage(brain, path).catch(() => null);
    if (!page) return;
    const head = `\n## Index of ${brain.id} (${page.path}, updated ${page.updated_at ?? 'undated'})\n`;
    const trimmed = trimPage(page.text, Math.min(share, pageCap, room() - 100) - head.length - 1);
    if (!trimmed.text) return;
    result.index.push({ ...page, brain: brain.id, text: trimmed.text, truncated: trimmed.truncated });
    add(head + trimmed.text);
  };
  const shareFor = (i: number) => Math.floor(budget * (cwdFirst ? (i === 0 ? 0.3 : 0.1) : 0.2 / brains.length));
  if (depth < 2) {
    await addMe();
    return finish('depth');
  }
  if (cwdFirst) await addIndex(brains[0]!, shareFor(0));
  await addMe();
  if (room() < 200) return finish('budget');
  result.stopped_at = 2;
  for (const [i, brain] of brains.entries()) {
    if (cwdFirst && i === 0) continue;
    await addIndex(brain, shareFor(i));
  }
  if (depth < 3) return finish('depth');
  if (room() < 200) return finish('budget');

  // Level 3: claims. Leaves a little room for chats when level 4 may run.
  result.stopped_at = 3;
  // Several topics need more room for chats: each topic may have its answer in a chat.
  const reserve = depth >= 4 && sessionsEnabled() ? Math.floor(budget * (topics.length >= 2 ? 0.3 : 0.15)) : 0;
  const byId = new Map(brains.map((b) => [b.id, b]));
  const lines: string[] = [];
  // Room for the heading and the "No matching claims." line, counted up front.
  used += 60;
  for (const hit of hits) {
    const view = toClaimView(byId.get(hit.brain_id)!, hit);
    const line = claimLine(view, brains.length > 1);
    // One row that does not fit must not hide the shorter rows after it.
    if (line.length + 1 > room() - reserve) continue;
    result.claims.push(view);
    lines.push(line);
    used += line.length + 1;
  }
  parts.push(
    `\n## Claims (${result.claims.length} of ${hits.length} found)`,
    ...(lines.length ? lines : ['Nothing in the brain matches this question. Say so, then look in Slack, the repo or the board; do not guess.']),
  );
  const live = liveCheckLine(question);
  if (live) parts.push(live);
  const strict = result.claims.filter((c) => c.match === 'all_words').length;
  if (depth < 4) return finish('depth');
  if (!sessionsEnabled()) return finish('done');
  // Strong claims for one topic do not answer the others, so several topics always read the chats.
  if (!explicitDepth && strict >= 3 && topics.length < 2) return finish('answered');
  if (room() < 150) return finish('budget');

  // Level 4: the caller's own chats in those brains. Never anyone else's.
  result.stopped_at = 4;
  try {
    const info: ChatSearchInfo = {};
    const chats = await sessionsForQuestion(userId, ids, stripped || question, 5, info, topics).catch((error) => {
      degraded.push(/timeout/i.test(String(error)) ? 'chats_timeout' : 'chats_failed');
      throw error;
    });
    if (info.path === 'legacy') degraded.push('chats_legacy');
    if (info.meaning === 'not_loaded') degraded.push('meaning_not_loaded');
    if (info.meaning === 'off') degraded.push('meaning_off');
    if (info.partial) degraded.push('chats_partial');
    const chatsHead = '\n## Your chats (private to you)';
    used += chatsHead.length + 1;
    const chatLines: string[] = [];
    for (const [i, chat] of chats.entries()) {
      // The first three chats carry their card; later ones a shorter excerpt.
      const line = sessionLine(chat, i < FULL_CHAT_LINES);
      if (line.length + 1 > room()) break;
      result.sessions.push(chat);
      chatLines.push(line);
      used += line.length + 1;
    }
    if (chatLines.length) parts.push(chatsHead, ...chatLines);
    // Only a state that may pass is worth a note: asking again cannot turn on a model that is switched off or build an index.
    const transient = degraded.filter((d) => ['meaning_not_loaded', 'chats_timeout', 'chats_failed', 'chats_partial'].includes(d));
    if (transient.length) noteDegraded(`(chat search ran weaker this time: ${transient.join(', ')}. Ask again if the chat you need is missing.)`);
  } catch (error) {
    console.error(JSON.stringify({ level: 'warn', at: 'context.sessions', message: String(error) }));
    if (!degraded.length) degraded.push('chats_failed');
    noteDegraded(`(chat search did not answer this time: ${degraded.join(', ')}. Ask again, or use search_sessions.)`);
  }
  return finish('done');

  /** A weaker step is said in the text too, when the budget has room for one line. */
  function noteDegraded(line: string): void {
    if (line.length + 1 > room()) return;
    parts.push(line);
    used += line.length + 1;
  }

  function finish(reason: ContextResult['stopped_because']): Omit<ContextResult, 'ms'> {
    const text = [...parts, ...pageParts].join('\n');
    return { ...result, stopped_because: reason, used: text.length, text };
  }
}

/**
 * Explicit `brain` wins (handled by the caller). Then brains named in the
 * question or the cwd hint, by a profile alias or the repo name. Then the
 * brains whose claims match the question best. At most two.
 */
export async function chooseBrains(
  reachable: BrainRow[],
  question: string,
  cwd?: string,
  repo?: string,
  personal?: () => Promise<BrainRow | null>,
): Promise<{ brains: BrainRow[]; how: 'cwd' | 'alias' | 'search' | 'none' }> {
  const hint = brainHint(cwd, repo);
  const fromFolder = hint ? await brainFromHint(reachable, hint, cwd, personal) : null;
  // With a folder hint the path is not searched for names: every folder under
  // the Resorsi tree says "resorsi" without being about it.
  const haystack = ` ${question} ${hint ? '' : (cwd ?? '')} `.toLowerCase();
  const named = reachable
    .map((brain) => {
      const hits = brainNames(brain).filter((name) => mentions(haystack, name));
      return { brain, score: hits.reduce((sum, name) => sum + name.length, 0) };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((s) => s.brain)
    .filter((b) => b.id !== fromFolder?.id);
  if (fromFolder) {
    if (named.length) return { brains: [fromFolder, named[0]!], how: 'cwd' };
    const best = (await searchedBrains(reachable, question)).find((b) => b.id !== fromFolder.id);
    return { brains: best ? [fromFolder, best] : [fromFolder], how: 'cwd' };
  }
  if (named.length) return { brains: named.slice(0, 2), how: 'alias' };
  const ranked = await searchedBrains(reachable, question);
  return ranked.length ? { brains: ranked, how: 'search' } : { brains: [], how: 'none' };
}

async function brainFromHint(reachable: BrainRow[], hint: NonNullable<BrainHint>, cwd: string | undefined, personal?: () => Promise<BrainRow | null>): Promise<BrainRow | null> {
  if (hint.kind === 'personal') {
    // A folder named after a brain (not the org-wide one, whose name is in every path) picks that brain.
    const byPath = cwd ? reachable.find((b) => !isOrgBrain(b) && brainNames(b).some((n) => mentions(` ${cwd.toLowerCase()} `, n))) : null;
    return byPath ?? (await personal?.()) ?? null;
  }
  if (hint.kind === 'brain') return reachable.find((b) => b.id.toLowerCase() === hint.id) ?? null;
  return reachable.find((b) => brainNames(b).some((n) => n === hint.name || hint.name.includes(n))) ?? null;
}

/** The (at most two) brains whose claims match the question best. */
async function searchedBrains(reachable: BrainRow[], question: string): Promise<BrainRow[]> {
  const hits = await searchClaims(reachable.map((b) => b.id), question, { limit: 30 });
  const score = new Map<string, number>();
  for (const hit of hits) {
    const weight = (hit.covered / Math.max(hit.terms, 1)) * (hit.match === 'all_words' ? 2 : 1);
    score.set(hit.brain_id, (score.get(hit.brain_id) ?? 0) + weight);
  }
  const byId = new Map(reachable.map((b) => [b.id, b]));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => byId.get(id)!);
}

function brainNames(brain: BrainRow): string[] {
  const profile = resolveProfile(brain.profile);
  const repo = brain.repo_name.toLowerCase();
  const fromRepo = [repo, repo.replace(/-knowledge$/, '')].filter((name) => !GENERIC_NAMES.has(name));
  return [...new Set([...profile.aliases.map((a) => a.toLowerCase()), ...fromRepo])].filter((n) => n.length >= 3);
}

/** The question with the chosen brains' names taken out. */
function withoutNames(question: string, brains: BrainRow[]): string {
  let text = ` ${question} `;
  for (const name of brains.flatMap(brainNames).sort((a, b) => b.length - a.length)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'gi'), '$1');
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** Whole-word match, so "art" does not pick a brain from "start". */
function mentions(haystack: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`).test(haystack);
}

/** The caller's own brain with a me card. Owned, not merely readable. */
async function personalBrain(userId: string, reachable: BrainRow[]): Promise<BrainRow | null> {
  const candidates = reachable.filter((b) => resolveProfile(b.profile).meCard);
  if (!candidates.length) return null;
  const login = await githubLoginForWorkosUser(userId).catch(() => null);
  return candidates.find((b) => isBrainOwner(b, userId, login)) ?? null;
}

/** Keeps whole lines up to `max` characters. */
export function trimPage(text: string, max: number): { text: string; truncated: boolean } {
  const clean = text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  if (max <= 0) return { text: '', truncated: clean.length > 0 };
  if (clean.length <= max) return { text: clean, truncated: false };
  const note = '\n[trimmed: read the page for the rest]';
  const lines = clean.split('\n');
  let out = '';
  for (const line of lines) {
    if (out.length + line.length + 1 + note.length > max) break;
    out += (out ? '\n' : '') + line;
  }
  // Cut at the end of a section, never right after a heading that has no body.
  const kept = out.split('\n');
  while (kept.length && (/^#{1,6} /.test(kept[kept.length - 1]!) || !kept[kept.length - 1]!.trim())) kept.pop();
  out = kept.join('\n');
  return { text: out ? out + note : '', truncated: true };
}

/** A claim row longer than this is cut: the id in the line opens the rest. */
const CLAIM_LINE_MAX = 700;

function claimLine(view: ClaimView, showBrain: boolean): string {
  const date = view.verified_at
    ? `verified ${view.verified_at}`
    : view.page_updated_at
      ? `page updated ${view.page_updated_at}`
      : 'undated';
  const where = `${showBrain ? `${view.brain} ` : ''}${view.page}:${view.line}`;
  const some = view.match === 'any_words' ? `, some words ${view.coverage}` : '';
  const old = ageDays(view.verified_at ?? view.page_updated_at);
  const stale = old !== null && old > 30 ? `, updated ${(view.verified_at ?? view.page_updated_at)!.slice(0, 10)}, may be stale` : '';
  const authority = view.authority ? `, ${view.authority}` : '';
  const flat = view.text.replace(/\s+/g, ' ');
  const text = flat.length > CLAIM_LINE_MAX ? `${flat.slice(0, CLAIM_LINE_MAX)} ... [cut: get_claim for the rest]` : flat;
  return `- ${text} [${date}${authority}${stale}; ${where}${some}; ${view.id.slice(0, 12)}]`;
}

function ageDays(date: string | null | undefined): number | null {
  const t = date ? Date.parse(date) : NaN;
  return Number.isNaN(t) ? null : (Date.now() - t) / 86_400_000;
}

/** Chats shown with their whole card; later ones get a short excerpt. */
const FULL_CHAT_LINES = 3;

function sessionLine(chat: SessionSummary, full = true): string {
  const at = (chat.card_updated_at ?? chat.updated_at ?? chat.started_at)?.slice(0, 10) ?? 'undated';
  // The card's "Where:" line names folders and tools; the title and date above say enough, and 100 characters per chat is room for one more chat.
  const card = (chat.card || chat.snippet || '').replace(/^\s*Where:[^\n]*\n?/i, '');
  // Later chats get a shorter card: enough to see what the chat was about, to be opened with show_session.
  const about = card.replace(/\s+/g, ' ').trim().slice(0, full ? 300 : 170);
  return `- ${chat.title} [chat, updated ${at}; ${chat.source}:${chat.id}]${about ? `\n  ${about}` : ''}`;
}

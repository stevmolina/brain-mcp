/**
 * Splits a long question into its topics, so each one is searched on its own.
 *
 * "Check the Manu selling proposal, the Eli health sector proposal and
 * Workshops in Hit" is three questions. Searched as one, its 14 words dilute
 * every match (a chat or claim about one topic covers a third of the words) and
 * the best-covering results are the ones that share only common words.
 * Searched as three, each topic can find its own answer, and the results are
 * fused so every topic gets a slot.
 *
 * Plain text rules, no model, no word list about any person or client:
 * sentences and commas and "and" / "y" split; a part is kept only when it has
 * two or more words that are not filler or ask words. Short questions are not
 * split. `CONTEXT_SPLIT=off` turns it off (used by the evaluation to compare).
 */
import { foldWord, isFiller } from './words.js';

/** Words that make a part look like a topic when it is only an ask ("where each one stands"). */
const FUNCTION_WORDS = new Set('the a an of in on at to for with from by is are was were be been being am it its into onto over'.split(' '));

const ASK_WORDS = new Set(
  `each one ones every all both another stands stand standing status going doing working work worked update
   updates recap remind reminded quick quickly please tell told know notes where when whether`.split(/\s+/).filter(Boolean),
);

/** Questions shorter than this many words are one topic already. */
const MIN_WORDS = 10;
const MAX_SEGMENTS = 4;

function contentWords(text: string): string[] {
  return text
    .split(/\s+/)
    .map((w) => w.replace(/['’]/g, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => w && !isFiller(w) && !FUNCTION_WORDS.has(foldWord(w)) && !ASK_WORDS.has(foldWord(w)));
}

export function topicSegments(question: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.CONTEXT_SPLIT === 'off') return [];
  const text = question.trim();
  if (text.split(/\s+/).length < MIN_WORDS) return [];
  // Sentence ends are a mark followed by a space (so "huevsite.io" and "v2.0" stay whole);
  // connectors are whole words only (a Unicode-aware boundary, so "además" works),
  // and the one-letter Spanish and Italian "y" and "e" only in lowercase between spaces.
  const parts = text
    .split(/[.?!;:]+(?=\s|$)|\n+/u)
    .flatMap((sentence) =>
      sentence
        .split(/,|\s&\s|(?<![\p{L}\p{N}-])(?:and|also|plus|then|as well as|además|ademas|tambien|también)(?![\p{L}\p{N}-])/giu)
        .flatMap((part) => part.split(/(?<=\s)[ye](?=\s)/u)),
    );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const words = contentWords(part);
    if (words.length < 2) continue;
    const segment = words.join(' ');
    const key = segment.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(segment);
  }
  // One topic is the whole question; nothing to gain from searching it twice.
  return out.length >= 2 ? out.slice(0, MAX_SEGMENTS) : [];
}

/** Reciprocal rank fusion of ranked lists: a hit high in any list comes first, high in several, higher. */
export function fuseLists<T>(lists: T[][], key: (item: T) => string, k = 10): T[] {
  const score = new Map<string, number>();
  const first = new Map<string, T>();
  for (const list of lists) {
    list.forEach((item, i) => {
      const id = key(item);
      score.set(id, (score.get(id) ?? 0) + 1 / (k + i + 1));
      if (!first.has(id)) first.set(id, item);
    });
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => first.get(id)!);
}

/** Takes one from each list in turn, skipping repeats: every topic gets slots near the top. */
export function interleave<T>(lists: T[][], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const list of lists) {
      const item = list[i];
      if (item === undefined || seen.has(key(item))) continue;
      seen.add(key(item));
      out.push(item);
    }
  }
  return out;
}

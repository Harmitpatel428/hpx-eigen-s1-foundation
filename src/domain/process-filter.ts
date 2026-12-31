/** A person's own filter over components: words looked for in the names of a component and its policy, and components ticked by hand. No database. */
export type FilterRule = { name: string; words: string[]; picks: string[] };
export type Named = { id: string; name: string; policyName: string };
export const MAX_FILTER_NAME = 40, MAX_WORDS = 20, MAX_WORD = 80, MAX_PICKS = 200, MAX_FILTERS = 30;

/** Without the signs that nobody sees: with them a name could look blank, or the same as another. */
export const clean = (v: string) => v.normalize('NFC').replace(/[\u00AD\u200B\u2060\uFEFF]/g, '').trim().replace(/\s+/g, ' ');
/** The two joiners shape letters in Indian scripts, so they are kept, but they make no difference between names. */
export const alike = (v: string) => clean(v.replace(/[\u200C\u200D]/g, '')).toLowerCase();

/** What a filter looks for. With neither words nor ticks it looks for its own name, also after it is renamed. */
export const wordsOf = (f: FilterRule) => (f.words.length || f.picks.length ? f.words : [f.name]).map(alike).filter(Boolean);

/** The ids of the components it shows. Asked each time, so a component added later is found too. */
export function matches(f: FilterRule, all: Named[]): Set<string> {
  const words = wordsOf(f), picks = new Set(f.picks);
  return new Set(all.filter(c => picks.has(c.id) || words.some(w => alike(c.name).includes(w) || alike(c.policyName).includes(w))).map(c => c.id));
}

/** Words as they are kept: tidy, none blank, none twice. */
export const tidyWords = (words: string[]) => words.map(clean).filter((w, i, all) => alike(w) && all.findIndex(o => alike(o) === alike(w)) === i);

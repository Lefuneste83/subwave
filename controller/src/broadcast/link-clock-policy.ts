// May a link's words state a clock time? Asked as the link is queued: only one
// that may is stamped with the air moment it was written for, and only a
// stamped link is dropped when its seam moves (queue/pure.ts linkClockDrifted).
//
// It must only ever be wrong one way, because a missed time airs a wrong one.
// So it does not look for times, which no pattern finds in every wording. It
// looks for a line that can't hold one: no number, in digits or words, and no
// clock word. "Six new tracks" states no time and still counts; that link is
// dropped if its seam moves, as every link was before. So is any link by a
// persona who speaks a language not listed here.
//
// Two things are let through, or few links would ever pass: a year on its own
// (1950-2099), and the French "une" and Greek "μια", which are the article far
// more often than one o'clock. As an hour they come with "heure", "ώρα" or
// "στη", which count.

import { personaLanguages } from '../settings/persona.js';
import { findClockPhrases } from './clock-phrases.js';

// Folded: lower case, no accents. Whole words, or a stem where it ends in *.
const CLOCK_WORDS: Record<string, string[]> = {
  english: ('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen '
    + 'eighteen nineteen twenty thirty forty fifty half quarter noon midday midnight oclock clock hour* minute* am pm').split(' '),
  french: ('deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize vingt* trente* quarante* '
    + 'cinquante* demi* quart midi minuit heure* minute*').split(' '),
  greek: ['στη μια', ...('δυο τρεις τρια τεσσερ* πεντε* εξι* εφτα* επτα* οκτω* οχτω* εννεα* εννια* δεκα* εντεκα* δωδεκα* '
    + 'εικοσι* τριαντα* σαραντα* πενηντα* μισι* μιση* τεταρτο ωρα ωρες λεπτ* μεσημερ* μεσανυχτ* πμ μμ').split(' ')],
};

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();

const PATTERNS = new Map(Object.entries(CLOCK_WORDS).map(([language, words]) => {
  const any = words.map(w => (w.endsWith('*') ? `${w.slice(0, -1)}\\p{L}*` : w.replace(' ', '\\s+'))).join('|');
  return [language, new RegExp(`(?<![\\p{L}\\p{N}])(?:${any})(?![\\p{L}\\p{N}])`, 'u')];
}));

const YEAR = /(?<![\p{L}\p{N}:.,])(?:19[5-9]\d|20\d\d)(?![\p{L}\p{N}:]|[.,]\d|\s*h(?!\p{L}))/gu;

export function mayStateClock(text: string, persona: unknown): boolean {
  const line = fold(text);
  if (/\p{N}/u.test(line.replace(YEAR, '')) || findClockPhrases(text).length > 0) return true;
  // "a.m.", "o'clock" and "π.μ." are read with their marks gone.
  const bare = line.replace(/[.'’]/g, '');
  const { primary, mix } = personaLanguages(persona);
  // Any persona may drop into English, so its words always count.
  return ['english', primary, ...mix].some((language) => {
    const pattern = PATTERNS.get(language.trim().toLowerCase());
    return !pattern || pattern.test(line) || pattern.test(bare);
  });
}

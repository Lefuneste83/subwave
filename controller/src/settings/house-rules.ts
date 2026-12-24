// Which station house rules (settings.djHouseRules) a speaker gets.
//
// The rules are one text for every DJ. A line holding only a language in
// brackets, `[Greek]`, starts a part for the DJs who speak it, up to the next
// such line; `[All]` goes back to rules for everyone. So a station's Greek
// grammar notes stop riding every French and English prompt.
//
// Only a full language name counts, alone on its line: a voice tag (`[laugh]`)
// names no language, and a two-letter word (`[so]`, `[no]`) is a language code
// too often to trust. Text with no such line is returned untouched, so a
// station that never used one keeps its prompts byte-identical.
//
// Languages compare through audio/correction-language.ts, as speech corrections
// do: "Greek", "Ελληνικά" and "Greek (Cyprus)" are one. Unlike a correction, a
// DJ's other languages (`alsoSpeaks`) count, since the DJ writes in them too.
// A speaker whose language can't be placed gets the rules for everyone only.

import { correctionLanguageLabel, correctionLanguageOf } from '../audio/correction-language.js';

const HEADING_RE = /^\s*\[([^[\]]+)\]\s*$/;
const NAME_MIN = 4;

/** The language code a line opens a part for, '' for everyone, or null when it is a rule. */
function headingOf(line: string): string | null {
  const name = HEADING_RE.exec(line)?.[1].trim();
  if (!name) return null;
  if (/^all(?: languages)?$/i.test(name)) return '';
  return name.length >= NAME_MIN ? correctionLanguageOf(name) : null;
}

/** The rules for a speaker of `languages`, '' when none are left. */
export function houseRulesFor(rules: string, languages: readonly string[]): string {
  const lines = rules.split(/\r?\n/);
  // A lone [All] scopes nothing, so only a language makes the text a scoped one.
  if (!lines.some((line) => headingOf(line))) return rules;
  const spoken = new Set(languages.map(correctionLanguageOf));
  const out: string[] = [];
  let applies = true;
  for (const line of lines) {
    const heading = headingOf(line);
    if (heading === null) {
      if (applies) out.push(line);
      continue;
    }
    applies = !heading || spoken.has(heading);
    // The label matters only to a speaker of several languages; it is kept for all.
    if (applies) out.push(heading ? `When speaking ${correctionLanguageLabel(heading)}:` : 'In every language:');
  }
  const kept = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // Labels with nothing under them are no rules.
  return kept.split('\n').some((l) => l.trim() && !/^(?:When speaking .+|In every language):$/.test(l)) ? kept : '';
}

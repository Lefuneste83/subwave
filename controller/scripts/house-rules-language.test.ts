// House rules for one language only (settings/house-rules.ts): a `[Greek]` line
// scopes what follows, on every prompt path, and text without one is untouched.
// Run: npm test -- house-rules

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTempDir } from './test-utils/temp-dir.js';

process.env.STATE_DIR = createTempDir(join(tmpdir(), 'subwave-house-language-'));

const { houseRulesFor } = await import('../src/settings/house-rules.js');
const settings = await import('../src/settings.js');
const { banterSystem } = await import('../src/llm/internal/prompts/banter.js');
const { exchangeSystem } = await import('../src/llm/internal/prompts/programme.js');
const { cohostedSkillSystem } = await import('../src/llm/internal/prompts/cohosted-skill.js') as Record<string, any>;

const RULES = 'Spell out units.\n\n[Greek]\n- GREEK RULE\n\n[French]\n- FRENCH RULE\n\n[All]\nUse [laugh] sparingly.';

test('each speaker gets the rules for everyone and those of its language', () => {
  assert.equal(houseRulesFor(RULES, ['Greek']),
    'Spell out units.\n\nWhen speaking Greek:\n- GREEK RULE\n\nIn every language:\nUse [laugh] sparingly.');
  assert.equal(houseRulesFor(RULES, ['English']), 'Spell out units.\n\nIn every language:\nUse [laugh] sparingly.');
  for (const name of ['Ελληνικά', 'el', 'Greek (Cyprus)']) assert.match(houseRulesFor(RULES, [name]), /GREEK/);
  const both = houseRulesFor(RULES, ['English', 'French']);
  assert.match(both, /When speaking French:\n- FRENCH/);
  assert.doesNotMatch(both, /GREEK/);
  // A language nobody can place gets nobody's rules but everyone's.
  assert.doesNotMatch(houseRulesFor(RULES, ['Klingon-ish']), /GREEK|FRENCH/);
});

test('a text that is all for another language leaves nothing', () => {
  assert.equal(houseRulesFor('[Greek]\n- GREEK RULE', ['French']), '');
  assert.equal(houseRulesFor('[Greek]\n\n[All]', ['Greek']), '');
});

test('without a language line the text is untouched, tags and codes included', () => {
  for (const text of ['Plain rule.', '[laugh]\nRule', '[so]\n[no]\nRule', '[All]\nRule', 'Say [Greek] names\nas written', 'a\n\n\n\nb']) {
    assert.equal(houseRulesFor(text, ['French']), text);
  }
});

test('every prompt path sends a DJ only its own', async () => {
  await settings.load();
  await settings.update({ djHouseRules: RULES } as never);
  const cast = (language: string) => {
    const host = { id: 'p_host', name: 'Nova', soul: 'warm', language };
    const guests = [{ id: 'p_guest', name: 'Rex', soul: 'loud', language }];
    return { host, guests, show: { name: 'Late' } };
  };
  const paths: Record<string, (language: string) => string> = {
    scripted: (language) => settings.renderDjPrompt({ id: 'p', name: 'Nova', soul: 'warm', language }),
    agent: (language) => settings.agentPersonaPreamble({ id: 'p', name: 'Nova', soul: 'warm', language }),
    banter: (language) => banterSystem(cast(language) as never),
    exchange: (language) => exchangeSystem({ ...cast(language), castBlock: '- p_host', beatTask: 'open' } as never),
    cohosted: (language) => cohostedSkillSystem({ ...cast(language), capability: { kind: 'x', desc: 'y' } }),
  };
  for (const [name, prompt] of Object.entries(paths)) {
    assert.match(prompt('Greek'), /GREEK RULE/, name);
    assert.doesNotMatch(prompt('Greek'), /FRENCH RULE/, name);
    assert.match(prompt('French'), /FRENCH RULE/, name);
    assert.doesNotMatch(prompt('French'), /GREEK RULE/, name);
    assert.match(prompt('French'), /Spell out units/, name);
  }
});

test('a DJ left with no rules gets no block at all', async () => {
  const dj = { id: 'p', name: 'Nova', soul: 'warm', language: 'French' };
  await settings.update({ djHouseRules: '' } as never);
  const off = settings.renderDjPrompt(dj);
  await settings.update({ djHouseRules: '[Greek]\n- GREEK RULE' } as never);
  assert.equal(settings.renderDjPrompt(dj), off);
});

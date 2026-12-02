import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextOccurrence } from '../src/data/repeat.ts';

const cases = JSON.parse(readFileSync(new URL('./repeat-cases.json', import.meta.url), 'utf8'));
test('frontend recurrence follows the same fixtures as the local agent', () => {
  for (const { name, rule, from, next } of cases) assert.equal(nextOccurrence(rule, from), next, name);
});

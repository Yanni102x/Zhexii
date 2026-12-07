import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextOccurrence } from '../src/data/repeat.ts';

const cases = JSON.parse(readFileSync(new URL('./repeat-cases.json', import.meta.url), 'utf8'));
test('frontend recurrence follows the same fixtures as the local agent', /* 验证前端重复日期计算与本地 Agent 共用一致案例 */ () => {
  for (const { name, rule, from, next } of cases) assert.equal(nextOccurrence(rule, from), next, name);
});

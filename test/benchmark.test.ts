import { test } from 'node:test';
import assert from 'node:assert/strict';
import { benchmark } from '../benchmark/compare.ts';
test('mocked batched strategy reduces requests while preserving tool operations', async () => {
  const baseline = await benchmark('sequential', 1), optimized = await benchmark('batched', 1);
  assert.equal(baseline.llmRequests, 7); assert.equal(optimized.llmRequests, 4);
  assert.equal(baseline.toolOperations, 4); assert.equal(optimized.toolOperations, 4);
  assert.ok(optimized.tokenConsumption < baseline.tokenConsumption);
});

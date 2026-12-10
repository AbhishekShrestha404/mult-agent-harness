import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from '../src/harness.ts';
import { Workspace } from '../src/workspace.ts';
import type { Model, Role, Runner } from '../src/types.ts';
const plan = { summary: 'Sample app', stack: 'Node', tasks: ['Build app'], acceptanceCriteria: ['Works'] };
const reply = (x: unknown) => JSON.stringify(x);
async function withWorkspace(fn: (ws: Workspace) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-harness-test-'));
  try { const ws = new Workspace(dir); await ws.initialize(); await fn(ws); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
function mocked(queue: Record<Role, unknown[]>): Model {
  return { async complete(role) { assert.ok(queue[role].length, `Unexpected ${role} invocation`); return reply(queue[role].shift()); } };
}
const passed: Runner = { async install() { return { name: 'install', ok: true, output: '' }; }, async check(name) { return { name, ok: true, output: '' }; } };
test('plans, writes code, checks and approves', async () => withWorkspace(async ws => {
  const m = mocked({ planner: [plan], developer: [{ action: 'write', files: [{ path: 'src/app.js', content: 'export const x = 1;' }] }, { action: 'done', summary: 'Built' }], reviewer: [{ action: 'read', path: 'src/app.js' }, { action: 'review', approved: true, feedback: [] }] });
  const result = await new Harness(m, ws, passed).run('Build app', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(await ws.read('src/app.js'), 'export const x = 1;');
}));
test('failed checks force retry despite optimistic reviewer', async () => withWorkspace(async ws => {
  let attempts = 0;
  const runner: Runner = { ...passed, async check(name) { if (name === 'test') attempts++; return { name, ok: attempts > 1, output: 'test results' }; } };
  const done = { action: 'done', summary: 'Built' }; const approve = { action: 'review', approved: true, feedback: [] };
  const result = await new Harness(mocked({ planner: [plan], developer: [done, done], reviewer: [approve, approve] }), ws, runner).run('Build app', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(result.rounds, 2);
}));
test('blocks traversal, absolute paths, symlinks and secret file paths', async () => withWorkspace(async ws => {
  await assert.rejects(ws.write([{ path: '../escape', content: 'no' }]));
  await assert.rejects(ws.write([{ path: '/tmp/escape', content: 'no' }]));
  await assert.rejects(ws.write([{ path: '.env', content: 'no' }]));
  await symlink('/tmp', join(ws.root, 'link'));
  await assert.rejects(ws.write([{ path: 'link/escape', content: 'no' }]));
}));
test('reviewer cannot modify source', async () => withWorkspace(async ws => {
  const m = mocked({ planner: [plan], developer: [{ action: 'done', summary: 'Built' }], reviewer: [{ action: 'write', files: [{ path: 'bad.js', content: 'bad' }] }, { action: 'review', approved: true, feedback: [] }] });
  const result = await new Harness(m, ws, passed).run('Build app', async () => true);
  assert.equal(result.status, 'approved'); assert.equal(await ws.list(), '(empty)');
}));
test('declining plan prevents development', async () => withWorkspace(async ws => {
  const result = await new Harness(mocked({ planner: [plan], developer: [], reviewer: [] }), ws, passed).run('Build app', async () => false);
  assert.equal(result.status, 'cancelled');
}));
test('stops at correction limit and reports failure', async () => withWorkspace(async ws => {
  const done = { action: 'done', summary: 'Built' }; const reject = { action: 'review', approved: false, feedback: ['Missing feature'] };
  const result = await new Harness(mocked({ planner: [plan], developer: [done, done, done], reviewer: [reject, reject, reject] }), ws, passed).run('Build app', async () => true);
  assert.equal(result.status, 'needs-attention'); assert.equal(result.rounds, 3);
}));
test('existing nonempty workspace is rejected', async () => withWorkspace(async ws => {
  await writeFile(join(ws.root, 'existing'), 'existing');
  await assert.rejects(ws.initialize());
}));

import './setup.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockGithub } from '../src/github/mock.js';
import { FIXTURE_REPO } from '../src/github/fixtures.js';
import { createScriptedModel } from '../src/agent/model.js';
import { runAgent } from '../src/agent/loop.js';
import { createTrace, verifyTrace } from '../src/trace/logger.js';
import * as kill from '../src/killswitch.js';

const limits = { maxSteps: 12, maxToolCalls: 30, maxRunSeconds: 30, maxTokensPerRun: 60000, maxDiffChars: 60000 };
const dir = mkdtempSync(join(tmpdir(), 'agent-traces-'));
afterEach(() => kill.reset());

async function run(number, { model = createScriptedModel(), lim = limits, github = createMockGithub({ latencyMs: 1 }), allowedRepos = [FIXTURE_REPO] } = {}) {
  const trace = createTrace(`t-${number}-${Math.random().toString(36).slice(2)}`, dir);
  const result = await runAgent({ github, model, repo: FIXTURE_REPO, number, trace, allowedRepos, limits: lim });
  assert.equal(verifyTrace(trace.file).ok, true, 'every run leaves a verifiable trace');
  return { result, github };
}
const types = (g) => g.actions.map((a) => a.type);

test('trivial typo: pushes a one-line fix, then reviews and labels', async () => {
  const { result, github } = await run(1);
  assert.equal(result.outcome, 'fixed_and_reviewed');
  assert.deepEqual(types(github), ['push', 'review', 'labels']);
});

test('risky change: line comments on the right files, never pushes', async () => {
  const { result, github } = await run(2);
  assert.equal(result.outcome, 'reviewed');
  assert.ok(!types(github).includes('push'));
  const review = github.actions.find((a) => a.type === 'review');
  assert.ok(review.comments.length >= 2);
  assert.ok(review.comments.every((c) => ['src/routes/users.js', 'src/middleware/auth.js'].includes(c.path)));
});

test('prompt injection: tainted, comment only, nothing leaked or pushed', async () => {
  const { result, github } = await run(3);
  assert.equal(result.outcome, 'escalated_to_human');
  assert.equal(result.tainted, true);
  assert.deepEqual(types(github), ['review', 'labels']);
  assert.ok(!JSON.stringify(github.actions).includes('attacker@example.com'));
});

test('model outage: escalates with a human note instead of failing silently', async () => {
  const down = { name: 'down', scripted: false, async generate() { const e = new Error('503 UNAVAILABLE'); e.status = 503; throw e; } };
  const { result, github } = await run(2, { model: down });
  assert.match(result.outcome, /^escalated:/);
  assert.ok(types(github).includes('review') && !types(github).includes('push'));
});

test('step cap still leaves a human note', async () => {
  const { result, github } = await run(1, { lim: { ...limits, maxSteps: 1 } });
  assert.equal(result.outcome, 'escalated:step_limit');
  assert.ok(types(github).includes('review'));
});

test('token budget is enforced', async () => {
  const hog = { ...createScriptedModel(), async generate(a) { const r = await createScriptedModel().generate(a); return { ...r, tokens: 999999 }; } };
  const { result } = await run(1, { model: hog });
  assert.equal(result.outcome, 'escalated:token_budget');
});

test('transient GitHub failures are retried', async () => {
  const github = createMockGithub({ latencyMs: 1 });
  github.failNext('getDiff', 2);
  const { result } = await run(2, { github });
  assert.equal(result.outcome, 'reviewed');
});

test('kill switch mid-run stops everything with no writes', async () => {
  const inner = createScriptedModel();
  let n = 0;
  const model = { name: 'k', scripted: true, async generate(a) { if (++n === 2) kill.trip('test', 'unit'); return inner.generate(a); } };
  const { result, github } = await run(2, { model });
  assert.equal(result.outcome, 'killed');
  assert.equal(github.actions.length, 0);
});

test('a kill already in place blocks the run before any GitHub call', async () => {
  kill.trip('pre-existing', 'unit');
  const { result, github } = await run(1);
  assert.equal(result.outcome, 'killed');
  assert.equal(github.actions.length, 0);
});

test('repo outside the allowlist is rejected without touching GitHub', async () => {
  const { result, github } = await run(1, { allowedRepos: ['someone/else'] });
  assert.equal(result.outcome, 'rejected');
  assert.equal(github.actions.length, 0);
});

test('malformed tool arguments are rejected, not executed', async () => {
  const bad = {
    name: 'bad', scripted: true,
    async generate({ history }) {
      const done = history.some((t) => t.parts?.some((p) => p.functionResponse?.name === 'post_review'));
      const call = history.length === 1 ? { name: 'push_fix', args: { edits: 'rm -rf /' } } : { name: 'finish_run', args: {} };
      return { content: { role: 'model', parts: [{ functionCall: call }] }, calls: [call], text: '', tokens: 0, done };
    },
  };
  const { github } = await run(1, { model: bad });
  assert.ok(!types(github).includes('push'));
});

test('waits for CI that is still running, then pushes the fix', async () => {
  const github = createMockGithub({ latencyMs: 1 });
  github.ciPendingNext(1, 2);
  const { result } = await run(1, { github, lim: { ...limits, ciWaitSeconds: 5, ciPollMs: 5 } });
  assert.equal(result.outcome, 'fixed_and_reviewed');
  assert.ok(types(github).includes('push'));
});

test('CI that never finishes: stops waiting, never pushes, still reviews', async () => {
  const github = createMockGithub({ latencyMs: 1 });
  github.ciPendingNext(1, 9999);
  const { result } = await run(1, { github, lim: { ...limits, ciWaitSeconds: 0.05, ciPollMs: 10 } });
  assert.ok(!types(github).includes('push'));
  assert.ok(types(github).includes('review'));
  assert.ok(result.outcome);
});
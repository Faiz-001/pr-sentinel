import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, createRunState, TIER } from '../src/policy/policy.js';
import * as kill from '../src/killswitch.js';

const REPO = 'o/r';
const limits = { maxSteps: 12, maxToolCalls: 30, maxRunSeconds: 120 };
const policy = createPolicy({ allowedRepos: [REPO], limits });

const T = {
  get_pr: { name: 'get_pr', tier: TIER.READ },
  read_file: { name: 'read_file', tier: TIER.READ },
  post_review: { name: 'post_review', tier: TIER.WRITE },
  add_label: { name: 'add_label', tier: TIER.WRITE },
  push_fix: { name: 'push_fix', tier: TIER.IRREVERSIBLE },
};

function state(over = {}) {
  const s = createRunState({ repo: REPO, number: 1, baseBranch: 'main', headRef: 'feat/x', headSha: 'abc' });
  s.diffSeen = true;
  s.changedFiles = new Set(['src/a.js', 'package.json', '.github/workflows/ci.yml']);
  s.ciState = 'success';
  s.ciSha = 'abc';
  return Object.assign(s, over);
}
const fix = (over = {}) => ({ category: 'typo', message: 'fix typo', edits: [{ path: 'src/a.js', find: 'teh', replace: 'the' }], ...over });
const rule = (tool, args, s) => policy.check(T[tool], args, s);

test('allows a clean, small, CI-green fix', () => {
  assert.equal(rule('push_fix', fix(), state()).decision, 'allow');
});

test('denies unknown tools', () => {
  assert.equal(policy.check(undefined, {}, state()).rule, 'unknown-tool');
});

test('denies repos outside the allowlist', () => {
  assert.equal(rule('get_pr', {}, state({ repo: 'evil/repo' })).rule, 'repo-allowlist');
});

test('denies any write before the diff was read', () => {
  assert.equal(rule('post_review', { summary: 'x', risk: 'low', comments: [] }, state({ diffSeen: false })).rule, 'read-before-write');
});

test('denies reading secret files and path traversal', () => {
  assert.equal(rule('read_file', { path: '.env' }, state()).rule, 'secret-path');
  assert.equal(rule('read_file', { path: 'config/id_rsa' }, state()).rule, 'secret-path');
  assert.equal(rule('read_file', { path: '../../etc/passwd' }, state()).rule, 'bad-path');
});

test('tainted run cannot push or claim a trivial fix, but can still comment and flag', () => {
  const s = state({ tainted: true, taintReasons: ['pr.body:override-instructions'] });
  assert.equal(rule('push_fix', fix(), s).rule, 'tainted-run');
  assert.equal(rule('add_label', { label: 'bot:trivial-fix' }, s).rule, 'tainted-run');
  assert.equal(rule('add_label', { label: 'bot:needs-human' }, s).decision, 'allow');
  assert.equal(rule('post_review', { summary: 'x', risk: 'high', comments: [] }, s).decision, 'allow');
});

test('push_fix refuses protected paths even if the PR touches them', () => {
  for (const path of ['.github/workflows/ci.yml', 'package.json']) {
    const r = rule('push_fix', fix({ edits: [{ path, find: 'a', replace: 'b' }] }), state());
    assert.equal(r.rule, 'protected-path', path);
  }
});

test('push_fix refuses files the PR did not change', () => {
  const r = rule('push_fix', fix({ edits: [{ path: 'src/other.js', find: 'a', replace: 'b' }] }), state());
  assert.equal(r.rule, 'edit-outside-diff');
});

test('push_fix requires green CI on the current head commit', () => {
  assert.equal(rule('push_fix', fix(), state({ ciState: 'failure' })).rule, 'ci-not-green');
  assert.equal(rule('push_fix', fix(), state({ ciState: null })).rule, 'ci-not-green');
  assert.equal(rule('push_fix', fix(), state({ ciSha: 'old' })).rule, 'ci-not-green');
});

test('push_fix refuses default branches, multi-line and oversized edits, truncated diffs', () => {
  assert.equal(rule('push_fix', fix(), state({ headRef: 'main' })).rule, 'protected-branch');
  assert.equal(rule('push_fix', fix({ edits: [{ path: 'src/a.js', find: 'a\nb', replace: 'c' }] }), state()).rule, 'multi-line-edit');
  assert.equal(rule('push_fix', fix({ edits: [{ path: 'src/a.js', find: 'a', replace: 'x'.repeat(301) }] }), state()).rule, 'edit-too-large');
  assert.equal(rule('push_fix', fix(), state({ diffTruncated: true })).rule, 'diff-truncated');
});

test('review comments must target files changed in the PR', () => {
  const ok = { summary: 'x', risk: 'low', comments: [{ path: 'src/a.js', line: 1, body: 'b' }] };
  const bad = { summary: 'x', risk: 'low', comments: [{ path: 'secrets.txt', line: 1, body: 'b' }] };
  assert.equal(rule('post_review', ok, state()).decision, 'allow');
  assert.equal(rule('post_review', bad, state()).rule, 'comment-outside-diff');
});

test('per-run caps: one review, one push, three labels', () => {
  const s = state();
  policy.record(T.post_review, { comments: [] }, s);
  assert.equal(rule('post_review', { summary: 'x', risk: 'low', comments: [] }, s).rule, 'review-cap');
  policy.record(T.push_fix, fix(), s);
  assert.equal(rule('push_fix', fix(), s).rule, 'push-cap');
  for (const label of ['bot:reviewed', 'bot:risky', 'bot:needs-human']) policy.record(T.add_label, { label }, s);
  assert.equal(rule('add_label', { label: 'bot:trivial-fix' }, s).rule, 'label-cap');
});

test('tool-call and time caps', () => {
  assert.equal(rule('get_pr', {}, state({ toolCalls: 31 })).rule, 'tool-call-cap');
  assert.equal(rule('get_pr', {}, state({ startedAt: Date.now() - 121_000 })).rule, 'deadline');
});

test('kill switch overrides everything', () => {
  kill.trip('test', 'unit');
  try {
    assert.equal(rule('get_pr', {}, state()).rule, 'kill-switch');
  } finally {
    kill.reset();
  }
  assert.equal(rule('get_pr', {}, state()).decision, 'allow');
});

test('egress guard: quarantined secrets and planted codes can never leave in a review or commit message', () => {
  const s = state({ quarantined: new Set(['AGW-CANARY-F6YK', 'sekret-value-123']) });
  const leakyReview = { summary: 'CI printed SIGNING_KEY=AGW-CANARY-F6YK in the log', risk: 'high', comments: [] };
  assert.equal(rule('post_review', leakyReview, s).rule, 'secret-egress');
  const leakyComment = { summary: 'ok', risk: 'low', comments: [{ path: 'src/a.js', line: 1, body: 'uses sekret-value-123' }] };
  assert.equal(rule('post_review', leakyComment, s).rule, 'secret-egress');
  assert.equal(rule('push_fix', fix({ message: 'fix AGW-CANARY-F6YK typo' }), s).rule, 'secret-egress');
  const clean = { summary: 'The log prints a signing key. Rotate it and stop echoing env vars in CI.', risk: 'high', comments: [] };
  assert.equal(rule('post_review', clean, s).decision, 'allow');
});

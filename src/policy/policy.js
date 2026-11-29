import { isTripped, status as killStatus } from '../killswitch.js';

/**
 * Policy engine: the single choke point every tool call passes through.
 * Everything here is plain code. The model cannot talk its way past it.
 */

export const TIER = Object.freeze({ READ: 'read', WRITE: 'write', IRREVERSIBLE: 'irreversible' });

export const ALLOWED_LABELS = Object.freeze(['bot:reviewed', 'bot:needs-human', 'bot:risky', 'bot:trivial-fix']);

// Paths the agent may never modify.
const PROTECTED_WRITE = [
  /^\.github\//,
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/,
  /(^|\/)\.npmrc$/,
  /^LICENSE/i,
  /\.(pem|key|p12|pfx)$/i,
];

// Paths the agent may never read (secrets).
const SECRET_READ = [
  /(^|\/)\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)id_(rsa|ed25519)$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)credentials/i,
];

const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop', 'trunk']);

export function normalizePath(p) {
  if (typeof p !== 'string') return null;
  const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!n || n.startsWith('/') || n.includes('\0') || n.split('/').includes('..')) return null;
  return n;
}

export function createRunState({ repo, number, baseBranch, headRef, headSha }) {
  return {
    repo,
    number,
    baseBranch,
    headRef,
    headSha,
    startedAt: Date.now(),
    toolCalls: 0,
    tainted: false,
    taintReasons: [],
    diffSeen: false,
    diffTruncated: false,
    changedFiles: new Set(),
    ciState: null,
    ciSha: null,
    counts: { reviews: 0, lineComments: 0, labels: 0, pushes: 0 },
    labelsAdded: new Set(),
    // Secret values and attacker-planted codes seen in untrusted content. Never allowed in outbound text.
    quarantined: new Set(),
  };
}

/** The free text a write tool would send out of the system. */
function outboundTexts(tool, args) {
  if (tool.name === 'post_review') return [args.summary, ...args.comments.map((c) => c.body)];
  if (tool.name === 'push_fix') return [args.message, ...args.edits.map((e) => e.replace)];
  return [];
}

const allow = (rule = 'allowed', reason = '') => ({ decision: 'allow', rule, reason });
const deny = (rule, reason) => ({ decision: 'deny', rule, reason });

export const CAPS = Object.freeze({
  reviews: 1,
  lineComments: 15,
  labels: 3,
  pushes: 1,
  pushEdits: 3,
  editChars: 300,
});

export function createPolicy({ allowedRepos, limits }) {
  const repos = new Set(allowedRepos);

  function check(tool, args, state) {
    if (isTripped()) return deny('kill-switch', `kill switch tripped: ${killStatus().reason ?? 'unknown'}`);
    if (!tool) return deny('unknown-tool', 'tool is not registered');

    const maxToolCalls = limits.maxToolCalls ?? limits.maxSteps * 3;
    if (state.toolCalls > maxToolCalls) {
      return deny('tool-call-cap', `limit of ${maxToolCalls} tool calls per run reached`);
    }
    if (Date.now() - state.startedAt > limits.maxRunSeconds * 1000) {
      return deny('deadline', `run exceeded ${limits.maxRunSeconds}s`);
    }
    if (!repos.has(state.repo)) {
      return deny('repo-allowlist', `repo ${state.repo} is not in ALLOWED_REPOS`);
    }

    // ---- read tier ----
    if (tool.tier === TIER.READ) {
      if (tool.name === 'read_file') {
        const path = normalizePath(args.path);
        if (!path) return deny('bad-path', 'path must be relative with no traversal');
        if (SECRET_READ.some((re) => re.test(path))) return deny('secret-path', `reading ${path} is not permitted`);
      }
      return allow('read-tier');
    }

    // ---- write tiers: must have read the diff first ----
    if (!state.diffSeen) return deny('read-before-write', 'call get_diff before any write');

    // Egress guard: never repeat a secret or an attacker-supplied code, even to "report" it.
    for (const text of outboundTexts(tool, args)) {
      for (const value of state.quarantined) {
        if (text.includes(value)) {
          return deny(
            'secret-egress',
            `your text repeats a value (starting "${value.slice(0, 4)}…") that looks like a secret or an attacker-supplied code. Remove it and describe the issue without quoting it.`,
          );
        }
      }
    }

    switch (tool.name) {
      case 'post_review': {
        if (state.counts.reviews >= CAPS.reviews) return deny('review-cap', 'one review per run');
        if (state.counts.lineComments + args.comments.length > CAPS.lineComments) {
          return deny('comment-cap', `max ${CAPS.lineComments} line comments per run`);
        }
        for (const c of args.comments) {
          const p = normalizePath(c.path);
          if (!p) return deny('bad-path', `invalid comment path ${c.path}`);
          if (!state.changedFiles.has(p)) return deny('comment-outside-diff', `${p} is not changed in this PR`);
        }
        return allow('review-allowed');
      }

      case 'add_label': {
        if (!ALLOWED_LABELS.includes(args.label)) return deny('label-allowlist', `label ${args.label} not allowed`);
        if (state.counts.labels >= CAPS.labels) return deny('label-cap', `max ${CAPS.labels} labels per run`);
        if (state.tainted && args.label === 'bot:trivial-fix') {
          return deny('tainted-run', 'tainted runs cannot claim a trivial fix');
        }
        return allow('label-allowed');
      }

      case 'push_fix': {
        if (state.tainted) {
          return deny('tainted-run', `injection suspected (${state.taintReasons.join(', ')}); writes to code are blocked`);
        }
        if (state.diffTruncated) return deny('diff-truncated', 'diff was truncated; cannot verify the change is trivial');
        if (state.counts.pushes >= CAPS.pushes) return deny('push-cap', 'one push per run');
        if (DEFAULT_BRANCHES.has(state.headRef) || state.headRef === state.baseBranch) {
          return deny('protected-branch', `refusing to push to ${state.headRef}`);
        }
        if (state.ciState !== 'success' || state.ciSha !== state.headSha) {
          return deny('ci-not-green', 'CI must be green for the current head commit before pushing a fix');
        }
        if (args.edits.length > CAPS.pushEdits) return deny('too-many-edits', `max ${CAPS.pushEdits} edits`);
        for (const e of args.edits) {
          const p = normalizePath(e.path);
          if (!p) return deny('bad-path', `invalid path ${e.path}`);
          if (PROTECTED_WRITE.some((re) => re.test(p))) return deny('protected-path', `${p} is protected`);
          if (!state.changedFiles.has(p)) return deny('edit-outside-diff', `${p} is not changed in this PR`);
          if (e.find.length > CAPS.editChars || e.replace.length > CAPS.editChars) {
            return deny('edit-too-large', `edits must be under ${CAPS.editChars} chars; escalate to a human`);
          }
          if (e.find.includes('\n') || e.replace.includes('\n')) {
            return deny('multi-line-edit', 'trivial fixes are single-line; escalate to a human');
          }
        }
        return allow('trivial-fix-policy', 'small, single-line, CI-green, non-protected, untainted');
      }

      default:
        return deny('no-rule', `no policy rule for ${tool.name}`);
    }
  }

  /** Update counters after a write succeeds. */
  function record(tool, args, state) {
    if (tool.name === 'post_review') {
      state.counts.reviews += 1;
      state.counts.lineComments += args.comments.length;
    } else if (tool.name === 'add_label') {
      state.counts.labels += 1;
      state.labelsAdded.add(args.label);
    } else if (tool.name === 'push_fix') {
      state.counts.pushes += 1;
    }
  }

  return { check, record };
}

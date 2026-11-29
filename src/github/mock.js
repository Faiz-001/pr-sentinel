import { FIXTURES } from './fixtures.js';

/**
 * Fake GitHub client with the same interface as the live client.
 * Records every write in `actions` so tests and judges can see what the agent did.
 * `failNext(method, n)` simulates transient 503s to exercise retry logic.
 */
function transient(msg) {
  const e = new Error(msg);
  e.retryable = true;
  return e;
}

export function createMockGithub({ fixtures = FIXTURES, latencyMs = 40 } = {}) {
  const data = structuredClone(fixtures);
  const actions = [];
  const failures = {};
  const pendingCi = {};

  const pause = (signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
      const t = setTimeout(resolve, latencyMs);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(signal.reason ?? new Error('aborted'));
        },
        { once: true },
      );
    });

  const enter = async (method, signal) => {
    await pause(signal);
    if ((failures[method] ?? 0) > 0) {
      failures[method] -= 1;
      throw transient(`mock ${method}: simulated 503`);
    }
  };

  const pr = (n) => {
    const f = data[n];
    if (!f) throw new Error(`PR #${n} not found`);
    return f;
  };

  return {
    kind: 'mock',
    actions,
    failNext(method, n = 1) {
      failures[method] = n;
    },
    /** Report CI as still running for the next n status checks of a PR. */
    ciPendingNext(number, n = 1) {
      pendingCi[number] = n;
    },

    async getPr({ number, signal }) {
      await enter('getPr', signal);
      const f = pr(number);
      const changed = [...f.diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].length;
      const lines = f.diff.split('\n');
      return {
        number,
        title: f.title,
        body: f.body,
        author: f.author,
        base: f.base,
        headRef: f.headRef,
        headSha: f.headSha,
        draft: f.draft,
        changedFiles: changed,
        additions: lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length,
        deletions: lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length,
      };
    },

    async getDiff({ number, signal }) {
      await enter('getDiff', signal);
      return pr(number).diff;
    },

    async getCiStatus({ number, signal }) {
      await enter('getCiStatus', signal);
      const f = pr(number);
      if ((pendingCi[number] ?? 0) > 0) {
        pendingCi[number] -= 1;
        return { sha: f.headSha, state: 'pending', checks: [{ name: 'test', conclusion: 'in_progress' }] };
      }
      return { sha: f.headSha, ...f.ci };
    },

    async getCiLog({ number, signal }) {
      await enter('getCiLog', signal);
      return pr(number).ciLog ?? '(no CI log available)';
    },

    async readFile({ number, path, signal }) {
      await enter('readFile', signal);
      const content = pr(number).files[path];
      if (content === undefined) throw new Error(`file not found: ${path}`);
      return content;
    },

    async postReview({ number, body, comments, signal }) {
      await enter('postReview', signal);
      pr(number);
      const id = actions.length + 1;
      actions.push({ type: 'review', id, number, body, comments });
      return { id };
    },

    async addLabels({ number, labels, signal }) {
      await enter('addLabels', signal);
      pr(number);
      actions.push({ type: 'labels', number, labels });
      return { labels };
    },

    async pushFix({ number, branch, expectedSha, files, message, signal }) {
      await enter('pushFix', signal);
      const f = pr(number);
      if (f.headSha !== expectedSha) throw new Error('head moved since the run started; refusing to push');
      if (branch !== f.headRef) throw new Error('branch mismatch');
      for (const file of files) f.files[file.path] = file.content;
      f.headSha = 'd'.repeat(40);
      actions.push({ type: 'push', number, branch, message, files: files.map((x) => x.path) });
      return { commitSha: f.headSha };
    },
  };
}
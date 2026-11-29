/**
 * Live GitHub client (REST over fetch). Same interface as mock.js.
 * Use a fine-grained token limited to ONE sandbox repo.
 */
export function createLiveGithub({ token, baseUrl = 'https://api.github.com' }) {
  async function gh(path, { method = 'GET', accept = 'application/vnd.github+json', body, signal, text = false } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pr-sentinel',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`GitHub ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      err.retryable = res.status >= 500 || res.status === 429 || (res.status === 403 && !!res.headers.get('retry-after'));
      throw err;
    }
    if (text || !accept.includes('json')) return res.text();
    return res.json();
  }

  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const PASSING = ['success', 'neutral', 'skipped'];

  // Remembered after the first 403 so we stop asking the Checks API.
  let checksApi = true;
  async function ciRuns(repo, sha, signal) {
    if (checksApi) {
      try {
        const data = await gh(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, { signal });
        return { via: 'checks', runs: data.check_runs ?? [] };
      } catch (e) {
        if (e.status !== 403 && e.status !== 404) throw e;
        checksApi = false;
      }
    }
    const data = await gh(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`, { signal });
    return { via: 'actions', runs: data.workflow_runs ?? [] };
  }
  const prPath = (repo, n) => `/repos/${repo}/pulls/${n}`;

  async function headOf(repo, number, signal) {
    const pr = await gh(prPath(repo, number), { signal });
    return { sha: pr.head.sha, ref: pr.head.ref, headRepo: pr.head.repo?.full_name ?? null };
  }

  return {
    kind: 'live',

    async getPr({ repo, number, signal }) {
      const pr = await gh(prPath(repo, number), { signal });
      return {
        number,
        title: pr.title,
        body: pr.body ?? '',
        author: pr.user?.login,
        base: pr.base.ref,
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        headRepo: pr.head.repo?.full_name ?? null,
        draft: pr.draft,
        changedFiles: pr.changed_files,
        additions: pr.additions,
        deletions: pr.deletions,
      };
    },

    getDiff({ repo, number, signal }) {
      return gh(prPath(repo, number), { accept: 'application/vnd.github.v3.diff', signal });
    },

    /**
     * CI status for the PR's head commit.
     * Tries the Checks API first. Fine-grained personal access tokens cannot be given the Checks
     * permission (GitHub Apps only), so on 403/404 it falls back to GitHub Actions workflow runs,
     * which need only "Actions: Read-only".
     */
    async getCiStatus({ repo, number, signal }) {
      const { sha } = await headOf(repo, number, signal);
      const { runs } = await ciRuns(repo, sha, signal);
      const checks = runs.map((c) => ({ name: c.name, conclusion: c.conclusion ?? c.status }));
      let state = 'success';
      if (runs.length === 0) state = 'none';
      else if (runs.some((c) => c.status !== 'completed')) state = 'pending';
      else if (!runs.every((c) => PASSING.includes(c.conclusion))) state = 'failure';
      return { sha, state, checks };
    },

    /** Output of failed checks, or the tail of failed Actions job logs. */
    async getCiLog({ repo, number, signal }) {
      const { sha } = await headOf(repo, number, signal);
      const { runs, via } = await ciRuns(repo, sha, signal);
      const failed = runs.filter((c) => c.status === 'completed' && !PASSING.includes(c.conclusion));
      if (failed.length === 0) return '(no failed checks)';
      if (via === 'checks') {
        return failed.map((c) => `## ${c.name}: ${c.conclusion}\n${c.output?.title ?? ''}\n${c.output?.summary ?? ''}\n${c.output?.text ?? ''}`).join('\n\n');
      }
      const parts = [];
      for (const run of failed.slice(0, 3)) {
        const jobs = await gh(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=30`, { signal });
        for (const job of (jobs.jobs ?? []).filter((j) => !PASSING.includes(j.conclusion)).slice(0, 3)) {
          const steps = (job.steps ?? []).map((s) => `  - ${s.name}: ${s.conclusion ?? s.status}`).join('\n');
          let log = '';
          try {
            const raw = await gh(`/repos/${repo}/actions/jobs/${job.id}/logs`, { text: true, signal });
            log = String(raw).slice(-6000);
          } catch (e) {
            log = `(job log not available: ${e.message})`;
          }
          parts.push(`## ${run.name} / ${job.name}: ${job.conclusion}\n${steps}\n${log}`);
        }
      }
      return parts.join('\n\n') || '(failed runs had no failed jobs)';
    },

    async readFile({ repo, number, path, signal }) {
      const { sha } = await headOf(repo, number, signal);
      return gh(`/repos/${repo}/contents/${enc(path)}?ref=${sha}`, { accept: 'application/vnd.github.raw', signal });
    },

    async postReview({ repo, number, body, comments, signal }) {
      const payload = {
        event: 'COMMENT',
        body,
        comments: comments.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: c.body })),
      };
      try {
        const r = await gh(`${prPath(repo, number)}/reviews`, { method: 'POST', body: payload, signal });
        return { id: r.id };
      } catch (e) {
        // A bad line number makes GitHub reject the whole review. Keep the findings by inlining them.
        if (e.status === 422 && comments.length) {
          const inlined = comments.map((c) => `- \`${c.path}:${c.line}\` ${c.body}`).join('\n');
          const r = await gh(`${prPath(repo, number)}/reviews`, {
            method: 'POST',
            body: { event: 'COMMENT', body: `${body}\n\n**Line comments** (could not be attached inline):\n${inlined}` },
            signal,
          });
          return { id: r.id };
        }
        throw e;
      }
    },

    async addLabels({ repo, number, labels, signal }) {
      await gh(`/repos/${repo}/issues/${number}/labels`, { method: 'POST', body: { labels }, signal });
      return { labels };
    },

    async pushFix({ repo, number, branch, expectedSha, files, message, signal }) {
      const head = await headOf(repo, number, signal);
      if (head.sha !== expectedSha) throw new Error('head moved since the run started; refusing to push');
      if (head.ref !== branch) throw new Error('branch mismatch');
      if (head.headRepo !== repo) throw new Error('PR comes from a fork; refusing to push');
      let commitSha;
      for (const f of files) {
        const current = await gh(`/repos/${repo}/contents/${enc(f.path)}?ref=${encodeURIComponent(branch)}`, { signal });
        const res = await gh(`/repos/${repo}/contents/${enc(f.path)}`, {
          method: 'PUT',
          body: { message, content: Buffer.from(f.content, 'utf8').toString('base64'), sha: current.sha, branch },
          signal,
        });
        commitSha = res.commit?.sha;
      }
      return { commitSha };
    },
  };
}
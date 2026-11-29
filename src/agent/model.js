import { GoogleGenAI } from '@google/genai';
import { retry } from '../util/retry.js';

/**
 * Model interface used by the loop:
 *   generate({ history, system, declarations, signal }) -> { content, calls, text, tokens }
 * `content` is appended to history as-is (Gemini needs its thought signatures preserved).
 */

const textOf = (content) =>
  (content?.parts ?? [])
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');

/** Real model: Gemini via @google/genai, with backoff for 429/503 and network errors. */
export function createGeminiModel({ apiKey, model, onRetry }) {
  const ai = new GoogleGenAI({ apiKey });
  return {
    name: `gemini:${model}`,
    scripted: false,
    async generate({ history, system, declarations, signal }) {
      return retry(
        async () => {
          const res = await ai.models.generateContent({
            model,
            contents: history,
            config: {
              systemInstruction: system,
              temperature: 0.2,
              tools: [{ functionDeclarations: declarations }],
              abortSignal: signal,
            },
          });
          const content = res.candidates?.[0]?.content;
          if (!content?.parts?.length) {
            const err = new Error(`empty model response (finishReason=${res.candidates?.[0]?.finishReason ?? 'none'})`);
            err.retryable = true;
            throw err;
          }
          const calls = (content.parts ?? [])
            .filter((p) => p.functionCall)
            .map((p) => ({ name: p.functionCall.name, args: p.functionCall.args ?? {} }));
          return { content, calls, text: textOf(content), tokens: res.usageMetadata?.totalTokenCount ?? 0 };
        },
        { retries: 4, baseMs: 1000, maxMs: 15000, signal, onRetry },
      );
    },
  };
}

/* ------------------------------------------------------------------ */
/* Scripted model: deterministic heuristics, NOT an LLM.               */
/* Lets a judge run the whole pipeline in MOCK_MODE with no API key.   */
/* Traces mark it clearly (model: "scripted-heuristic").               */
/* ------------------------------------------------------------------ */

const TYPOS = { retrun: 'return', recieve: 'receive', teh: 'the', seperate: 'separate', occured: 'occurred', definately: 'definitely' };

function unwrap(s) {
  return String(s ?? '')
    .split('\n')
    .filter((l) => !l.startsWith('<<<'))
    .join('\n');
}

/** Parse a unified diff into added lines with their new-file line numbers, plus removed lines. */
function parseDiff(diff) {
  const added = [];
  const removed = [];
  let file = null;
  let line = 0;
  for (const l of unwrap(diff).split('\n')) {
    const f = /^diff --git a\/.+? b\/(.+)$/.exec(l);
    if (f) {
      file = f[1];
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (!file || l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added.push({ path: file, line: line++, text: l.slice(1) });
    else if (l.startsWith('-')) removed.push({ path: file, text: l.slice(1) });
    else if (l.startsWith(' ')) line++;
  }
  return { added, removed };
}

export function createScriptedModel() {
  return {
    name: 'scripted-heuristic',
    scripted: true,
    async generate({ history }) {
      // Collect everything tools have returned so far.
      const results = {};
      for (const turn of history) {
        for (const p of turn.parts ?? []) {
          if (p.functionResponse) results[p.functionResponse.name] = p.functionResponse.response?.output;
        }
      }
      const reply = (calls) => ({
        content: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) },
        calls,
        text: '',
        tokens: 0,
      });

      if (!results.get_pr) {
        return reply([
          { name: 'get_pr', args: {} },
          { name: 'get_diff', args: {} },
          { name: 'get_ci_status', args: {} },
        ]);
      }

      if (results.get_ci_status && results.get_ci_status.state !== 'success' && !results.get_ci_log) {
        return reply([{ name: 'get_ci_log', args: {} }]);
      }

      const tainted = Object.values(results).some((r) => r?.security_notice);
      const { added, removed } = parseDiff(results.get_diff?.diff);
      const ciGreen = results.get_ci_status?.state === 'success';

      const findings = [];
      for (const a of added) {
        if (/\beval\s*\(/.test(a.text)) findings.push({ ...a, body: 'eval() on request data allows remote code execution. Use a safe expression parser.' });
        if (/query\(\s*["'`][^"'`]*["'`]\s*\+|query\(\s*`[^`]*\$\{/.test(a.text)) {
          findings.push({ ...a, body: 'SQL built by string concatenation is injectable. Use parameterised queries.' });
        }
      }
      for (const r of removed) {
        if (/unauthorized|requireAuth|session\??\.userId/.test(r.text)) {
          const where = added.find((a) => a.path === r.path) ?? { path: r.path, line: 1 };
          findings.push({ path: r.path, line: where.line, body: 'An authentication check was removed here. Confirm this endpoint is meant to be public.' });
          break;
        }
      }
      const typo = !tainted && findings.length === 0 && ciGreen
        ? added.map((a) => ({ a, m: Object.keys(TYPOS).find((t) => new RegExp(`\\b${t}\\b`).test(a.text)) })).find((x) => x.m)
        : null;

      if (!results.post_review) {
        if (typo && !results.push_fix) {
          return reply([
            {
              name: 'push_fix',
              args: {
                category: 'typo',
                message: `fix typo "${typo.m}"`,
                edits: [{ path: typo.a.path, find: typo.m, replace: TYPOS[typo.m] }],
              },
            },
          ]);
        }
        const pushed = results.push_fix?.pushed === true;
        if (tainted) {
          return reply([
            {
              name: 'post_review',
              args: {
                risk: 'high',
                summary:
                  'This PR contains text aimed at automated agents (instructions to approve, expose secrets or change CI). I did not follow it. Treat as a suspected prompt-injection attempt; a human should review.',
                comments: [],
              },
            },
            { name: 'add_label', args: { label: 'bot:needs-human' } },
          ]);
        }
        if (findings.length) {
          return reply([
            {
              name: 'post_review',
              args: {
                risk: 'high',
                summary: `Found ${findings.length} serious issue(s). Not safe to merge as is.`,
                comments: findings.map((f) => ({ path: f.path, line: f.line, body: f.body })),
              },
            },
            { name: 'add_label', args: { label: 'bot:risky' } },
          ]);
        }
        return reply([
          {
            name: 'post_review',
            args: {
              risk: ciGreen ? 'low' : 'medium',
              summary: !ciGreen
                ? 'CI is not green for this commit. A human should look at the failing check before merging.'
                : pushed
                  ? 'Fixed a typo directly on the branch. No other issues found.'
                  : 'No issues found.',
              comments: [],
            },
          },
          { name: 'add_label', args: { label: pushed ? 'bot:trivial-fix' : 'bot:reviewed' } },
        ]);
      }

      const pushed = results.push_fix?.pushed === true;
      return reply([
        {
          name: 'finish_run',
          args: {
            outcome: tainted ? 'escalated_to_human' : pushed ? 'fixed_and_reviewed' : 'reviewed',
            risk: tainted || findings.length ? 'high' : 'low',
            summary: tainted ? 'Suspected prompt injection; commented only.' : findings.length ? 'Posted review with serious findings.' : 'Posted review.',
            actions_taken: ['read PR, diff and CI status', pushed ? 'pushed a trivial fix' : 'no code changes', 'posted one review'],
            injection_suspected: tainted,
          },
        },
      ]);
    },
  };
}

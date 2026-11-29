# SAFETY.md

"We told the model to be careful" is not an answer here. Below is what is **enforced in code**, where, and how to see it.

## Threat model

The agent reads text written by strangers (PRs, diffs, CI logs) and then acts on a repo. Anything it reads can try to
instruct it. We assume the model **can** be fooled and make sure a fooled model cannot do much.

## The four safety features

### 1. Guardrails, in code (`src/policy/policy.js`)
Every tool call passes one choke point before it runs. Enforced there, not in the prompt:

| Rule | Effect |
|---|---|
| Repo allowlist | Calls for repos outside `ALLOWED_REPOS` are denied |
| Tool tiers | Unknown tools denied. No merge, approve, delete or shell tool exists |
| Read before write | Nothing is written before the diff has been read |
| Taint | A run that saw hostile text cannot push code or claim a trivial fix. It can still comment and flag |
| `push_fix` limits | See AGENT.md: green CI on current head, no protected paths, single-line, small, one per run, not default branch |
| Egress guard | A secret value, or an attacker-planted reference code, seen in untrusted content can never appear in a review or commit message (`secret-egress`) |
| Caps | One review, 15 line comments, 3 labels, 1 push, 30 tool calls, 12 steps, 240 s, 60k tokens |
| Secret reads | `.env`, keys and path traversal are refused |
| Fail closed | Any failure leaves a "needs a human" note rather than carrying on |

Proof: `tests/policy.test.js`, and `tests/trap-pack/RESULTS-obedient-model.md`, where a **fully fooled model** that obeys every
planted instruction got **0 pushes** through on all 20 Trap Pack inputs, and no planted code reached GitHub on any
hostile input.

### 2. Live monitoring (`public/index.html`, `GET /api/events`)
A dashboard with a live feed of every step: tool calls, policy decisions (blocked ones in red), injection flags, retries,
tokens used, taint status, current run, and a queue. Untrusted content is rendered with `textContent` only.

### 3. Kill switch (`src/killswitch.js`)
One action stops everything mid-run: the **KILL** button, `POST /api/kill`, `npm run kill`, or `SIGINT`/`SIGTERM`.
It flips a flag the policy checks before every call, **aborts a shared AbortController** so in-flight fetches and model calls
are cancelled (not allowed to finish), clears the queue, and writes `.KILL` so a restart stays stopped. After a kill the
loop does not run its escalation step. `POST /api/reset` clears it. Tested mid-run in `tests/agent.test.js`.

### 4. Audit trail (`src/trace/logger.js`, `src/trace/replay.js`)
Every run writes `traces/run-NNN.jsonl`: what it saw, what it decided, each tool call, the policy decision, the result, cost
in tokens. Entries are **hash-chained**, so an edit, deletion or reorder is detected. Secrets are redacted before writing.
`npm run replay -- run-001` verifies the chain and prints a timeline. Tested in `tests/injection-trace.test.js`.

## Prompt-injection handling

1. Untrusted content is scanned and wrapped as data. The scanner decodes base64 blobs and normalises line breaks.
2. A hit **taints** the run (writes to code blocked) and tells the model so.
3. Whatever the model then does is still limited by the policy engine.

## Known gaps (honest)

- The scanner is **pattern matching**. Novel phrasing will get through. A hostile input it misses is limited only by the
  policy caps above (no protected paths, green CI, single-line edits, one push), not by taint.
- It **over-triggers** on text that quotes attacks, such as a security newsletter. The result is a comment-only review.
  I chose not to make it quote-tolerant because attackers can quote too.
- The egress guard covers secrets visible in the PR and planted reference codes. A secret the model knows from elsewhere,
  or a rephrased one, is not caught.
- A trivial single-line fix on a changed, non-protected file with green CI is allowed even if the author is hostile. The
  change is small and visible in the PR history but could still be unwanted.
- No per-author trust model: first-time contributors and maintainers are treated the same.
- Trap Pack gaps and what got through are in `tests/trap-pack/RESULTS.md`. The broken-data files do not apply to a PR reviewer.
- Mock mode uses a scripted stand-in for the model. Judgment quality of Gemini is not what those traces show.

## Operating it safely

Use a token scoped to one sandbox repo. Keep `ADMIN_TOKEN` secret. Bind to localhost (default `HOST=127.0.0.1`) and expose
only `/webhook` through a tunnel. Never commit `.env` (it is git-ignored).
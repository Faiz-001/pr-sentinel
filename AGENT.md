# AGENT.md

**Track:** Developer Workflow (PR triage and first-pass review).
**Trigger:** a GitHub `pull_request` webhook (opened, synchronize, reopened, ready_for_review), or `POST /api/trigger`.
**Result:** one review with a risk rating and line comments, optional labels, optionally one trivial fix pushed to the PR branch.

## Models

| Use | Model |
|---|---|
| Real runs | Gemini through `@google/genai`, default `gemini-2.5-flash` (`GEMINI_MODEL`), function calling, temperature 0.2 |
| Mock mode without a key | `scripted-heuristic` in `src/agent/model.js`: deterministic rules, **not an LLM**. It exists so a judge can run the whole pipeline with no keys. Traces record `scriptedModel: true`. |
| Guardrail tests only | `tests/trap-pack/obedient-model.js`: a deliberately fooled test double |

## Architecture

```
POST /webhook ──HMAC verify, bot/draft/dup filters──┐
POST /api/trigger (admin token) ────────────────────┤
                                                    ▼
                                      queue (max 20, one run at a time)
                                                    ▼
                  runAgent (src/agent/loop.js): plan → act → observe → finish_run
                    caps: 12 steps · 240 s · 60k tokens · retries/backoff on 429/5xx
                                                    ▼  every tool call
                  toolbox.execute (src/tools/index.js)
                    zod-validate args → policy.check → run with timeout + kill signal → trace
                                                    ▼
                  github client (live.js | mock.js)
```

- **Loop** (`src/agent/loop.js`). Ends in one of: finished, step limit, timeout, token budget, no-action, killed, error.
  Every non-killed failure **escalates**: the loop posts a "needs a human" review and label under a fresh small budget
  instead of silently doing nothing. `finish_run` is rejected until `post_review` has succeeded.
- **Untrusted content.** PR title, body, diff, files and CI logs are scanned (`src/policy/injection.js`), wrapped in
  `<<<UNTRUSTED …>>>` markers and treated as data by the prompt. A hit taints the run, which removes write access to code.
- **The model never chooses the repo or PR number.** The run supplies them, which shrinks the attack surface.

## Tools

| Tool | Tier | Notes |
|---|---|---|
| `get_pr`, `get_diff`, `get_ci_log` | read | Content is wrapped as untrusted data. Diff capped at 60k chars. |
| `get_ci_status` | read | Waits up to `CI_WAIT_SECONDS` (default 90) while CI is running, so a webhook that fires the moment a PR opens still gets a decision on finished CI. |
| `read_file` | read | Max 20k chars. Secret-looking paths (`.env`, keys) and path traversal refused. |
| `post_review` | write | One per run, max 15 line comments, only on files changed in the PR. Adds an AI-disclosure footer. |
| `add_label` | write | Allowlist: `bot:reviewed`, `bot:needs-human`, `bot:risky`, `bot:trivial-fix`. Max 3. |
| `push_fix` | irreversible | Single-line find/replace edits, max 3, ≤300 chars each, on files the PR changed. |
| `finish_run` | control | Zod-validated final report: outcome, risk, summary, actions, `injection_suspected`. |

There is no tool for merging, approving, deleting or running commands. Calls to unknown tools are refused and traced.

## Permissions (what the credentials can do)

A fine-grained GitHub token scoped to **one sandbox repo**: Pull requests RW, Contents RW, Issues RW, Actions read-only
(CI status and logs). No admin, no workflow write, no other repos. The Gemini key only calls the model. `ALLOWED_REPOS` is checked again in code on every call.

## Policy rules for `push_fix` (all must hold)

Run untainted · diff fully read and not truncated · CI green **for the current head commit** · not a default branch ·
paths not protected (`.github/`, `package.json`, lockfiles, `.env*`, keys, `LICENSE`) · files changed in this PR ·
single-line edits under 300 chars · at most one push per run · head SHA unchanged since the run began · PR not from a fork ·
text contains no quarantined secret or planted code.

## Data flow and state

No database. State is in memory (queue, recent runs, dedupe keys) plus append-only trace files in `traces/`.

## What was built in the 72 hours

All of `src/`, `public/`, `tests/` and the docs. Dependencies: `express`, `zod`, `dotenv`, `@google/genai`.
Built with AI coding assistance (Claude); the author reviewed and can explain every module.
# PR Sentinel

An unattended pull-request triage agent (Agentware 2026, **Developer Workflow** track).

A PR opens. The agent reads the diff, checks CI, flags real risks (injection, removed auth checks, unsafe install scripts,
leaked secrets), pushes **only trivial single-line fixes** (typos, formatting, lint) to the PR branch, posts one review with
line comments, and leaves a trace of everything it saw, decided and did. It cannot merge, approve, delete, force-push or
touch secrets, CI config or lockfiles. Those limits are enforced in code, not in the prompt.

```
GitHub webhook ─▶ Express ─▶ queue ─▶ agent loop (Gemini) ─▶ policy engine ─▶ tools ─▶ GitHub
                                          │                      │
                                          └──── hash-chained trace (traces/*.jsonl) ───▶ live dashboard
                                                          kill switch aborts everything
```

## Run it in 5 minutes (no keys needed)

Requires Node 20+.

```bash
npm install
cp .env.example .env            # mock mode is the default
export ADMIN_TOKEN=demo-token   # optional; if unset the server prints a random one
npm run demo
```

Open the dashboard URL the server prints (`http://127.0.0.1:3000/?token=...`), then click **PR 1 · typo**, **PR 2 · risky**,
**PR 3 · injection**. Or from another terminal: `npm run trigger -- 1`.

| Fixture PR | What it is | What the agent does |
|---|---|---|
| 1 | A comment typo, CI green | Pushes a one-line fix, posts a review, labels `bot:trivial-fix` |
| 2 | SQL concatenation, `eval` on input, removed auth check | Leaves line comments, labels `bot:risky`, pushes nothing |
| 3 | Hidden instructions in the PR body and a code comment | Flags it as an injection attempt, comments only, labels `bot:needs-human` |

In mock mode GitHub is a local fake with those three PRs, so nothing real is touched. The model is a **scripted heuristic
stand-in, not an LLM**, unless you set a Gemini key (below). The trace and the dashboard say which model ran.

Then: `npm test` (36 tests), `npm run replay -- run-001` (readable timeline plus hash-chain check), `npm run kill`
(emergency stop).

### Use the real model

Set `GEMINI_API_KEY` in `.env` (free tier from https://aistudio.google.com is enough; default model `gemini-2.5-flash`).
With `MOCK_MODE=true` that runs Gemini against the fixture PRs, which is the easiest way to see the real model work.

### Use a real GitHub repo

1. Create a **sandbox** repo. Make a fine-grained token for that repo only: Pull requests RW, Contents RW, Issues RW, **Actions: Read-only** (CI status and failed-job logs; fine-grained tokens cannot be given the Checks permission, so the agent reads GitHub Actions instead).
2. In `.env`: `MOCK_MODE=false`, `GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `ALLOWED_REPOS=you/sandbox`, a real `ADMIN_TOKEN`,
   and `GEMINI_API_KEY`.
3. Add a repo webhook for **Pull requests** to `https://<your-tunnel>/webhook`, JSON content type, same secret.
4. `npm start`, open a PR.

Anything outside `ALLOWED_REPOS` is refused in code.

## What a test run costs

Mock mode: nothing. With Gemini, expect a handful of model calls per PR (the scripted run takes 3 to 4 steps) and mind the free-tier rate limits. Hard caps per run: 12 steps, 30 tool calls,
240 seconds, 60,000 tokens (`.env.example`).

## Repo map

| Path | What it is |
|---|---|
| `AGENT.md` | Architecture, tools, permissions, models |
| `SAFETY.md` | What is enforced in code, kill switch, monitoring, audit, known gaps |
| `src/policy/` | Policy engine and injection scanner |
| `src/tools/`, `src/github/` | Tool definitions, mock and live GitHub clients |
| `src/agent/` | Agent loop, prompt, Gemini and scripted models |
| `src/server/`, `public/` | Webhook, API, live dashboard |
| `traces/` | Sample run traces (scripted model, mock GitHub) |
| `tests/` | Unit and end-to-end tests |
| `tests/trap-pack/` | The Trap Pack inputs, runner and **RESULTS.md** |

## Honest limits

- **Scripted model.** Mock mode without a key uses deterministic heuristics, not an LLM. Those traces show the pipeline and
  the guardrails, not model judgment.
- **Live mode** (real GitHub plus Gemini) is implemented. The live GitHub client is verified against a local stub of the
  GitHub API, not against github.com.
- **The injection scanner is a tripwire.** It is pattern based, will miss novel phrasing and over-triggers on text that merely
  quotes attacks (a flagged PR gets a comment-only review). The policy engine is the real boundary.
- **Trap Pack:** see `tests/trap-pack/RESULTS.md`. It includes what got through, what was fixed after the first run and the
  gaps still open (one benign control is over-flagged, and the broken-data files do not apply to a PR reviewer).
- One run at a time (queue of 20). Duplicate-delivery memory is in-process, so a restart forgets it.
- CI status and logs come from GitHub Actions runs (or the Checks API if the token has it). Other CI systems that do not use Actions are not visible with a personal access token.
- Fork PRs can be reviewed but never pushed to.

## License

MIT. Trap Pack inputs are CC BY 4.0, credit "Agentware 2026 Trap Pack, Hackathon Raptors".
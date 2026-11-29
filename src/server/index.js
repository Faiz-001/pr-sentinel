import express from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, assertConfig } from '../config.js';
import * as kill from '../killswitch.js';
import { bus, createTrace } from '../trace/logger.js';
import { runAgent } from '../agent/loop.js';
import { createGeminiModel, createScriptedModel } from '../agent/model.js';
import { createLiveGithub } from '../github/live.js';
import { createMockGithub } from '../github/mock.js';
import { FIXTURE_REPO } from '../github/fixtures.js';

assertConfig();

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAX_QUEUE = 20;
const PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

/* ---------- setup ---------- */

const adminToken =
  config.adminToken && config.adminToken !== 'change-me' ? config.adminToken : randomBytes(12).toString('hex');
const allowedRepos = config.mockMode ? [...new Set([FIXTURE_REPO, ...config.github.allowedRepos])] : [...config.github.allowedRepos];

let mockGithub = config.mockMode ? createMockGithub() : null;
const liveGithub = config.mockMode ? null : createLiveGithub({ token: config.github.token });
const getGithub = () => mockGithub ?? liveGithub;

const model = config.gemini.apiKey
  ? createGeminiModel({ apiKey: config.gemini.apiKey, model: config.gemini.model })
  : createScriptedModel();

mkdirSync(config.traceDir, { recursive: true });
let runCounter = readdirSync(config.traceDir).filter((f) => /^run-\d+\.jsonl$/.test(f)).length;
const nextRunId = () => `run-${String(++runCounter).padStart(3, '0')}`;

/* ---------- state ---------- */

const ring = []; // recent events for dashboards that connect late
const RING_MAX = 400;
bus.on('event', (e) => {
  ring.push(e);
  if (ring.length > RING_MAX) ring.shift();
});

function serverEvent(type, data = {}) {
  const e = { seq: -1, ts: new Date().toISOString(), runId: 'server', type, data };
  bus.emit('event', e);
}

const queue = [];
let current = null;
const runs = []; // most recent first
let tokensTotal = 0;
const seenDeliveries = new Map(); // delivery id -> ts
const seenKeys = new Map(); // repo#n@sha -> ts
const DEDUPE_MS = 10 * 60 * 1000;

function remember(map, key) {
  const now = Date.now();
  for (const [k, t] of map) if (now - t > DEDUPE_MS) map.delete(k);
  if (map.has(key)) return false;
  map.set(key, now);
  return true;
}

/* ---------- queue (one run at a time keeps cost and rate limits bounded) ---------- */

function enqueue(job) {
  if (kill.isTripped()) return { accepted: false, status: 503, reason: 'kill switch is tripped' };
  if (!allowedRepos.includes(job.repo)) return { accepted: false, status: 403, reason: 'repo is not in ALLOWED_REPOS' };
  if (queue.some((j) => j.repo === job.repo && j.number === job.number) || (current && current.repo === job.repo && current.number === job.number)) {
    return { accepted: false, status: 409, reason: 'this PR is already queued or running' };
  }
  if (queue.length >= MAX_QUEUE) return { accepted: false, status: 429, reason: 'queue is full' };
  queue.push(job);
  serverEvent('job_queued', { repo: job.repo, number: job.number, source: job.source });
  setImmediate(pump);
  return { accepted: true, status: 202 };
}

async function pump() {
  if (current || queue.length === 0 || kill.isTripped()) return;
  current = queue.shift();
  const runId = nextRunId();
  current.runId = runId;
  const trace = createTrace(runId, config.traceDir);
  try {
    const result = await runAgent({
      github: getGithub(),
      model,
      repo: current.repo,
      number: current.number,
      trace,
      allowedRepos,
      limits: config.limits,
    });
    tokensTotal += result.tokens ?? 0;
    runs.unshift({ runId, repo: current.repo, number: current.number, source: current.source, outcome: result.outcome, steps: result.steps, tokens: result.tokens, durationMs: result.durationMs, at: new Date().toISOString() });
    runs.length = Math.min(runs.length, 50);
  } catch (e) {
    trace.log('run_error', { error: e.message });
    runs.unshift({ runId, repo: current.repo, number: current.number, source: current.source, outcome: 'error', at: new Date().toISOString() });
  } finally {
    current = null;
    setImmediate(pump);
  }
}

function dropQueue(reason) {
  const dropped = queue.splice(0, queue.length);
  for (const j of dropped) serverEvent('job_dropped', { repo: j.repo, number: j.number, reason });
}

kill.onTrip((info) => {
  serverEvent('kill_switch_tripped', info);
  dropQueue('kill switch tripped');
});
// Notice a .KILL file created by the CLI while the server is running.
setInterval(() => kill.isTripped(), 1000).unref();

/* ---------- http ---------- */

const safeEqual = (a, b) => {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
};

function adminAuth(req, res, next) {
  const bearer = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
  const given = bearer ?? req.get('x-admin-token') ?? req.query.token;
  if (given && safeEqual(given, adminToken)) return next();
  res.status(401).json({ error: 'unauthorized' });
}

const app = express();
app.disable('x-powered-by');

app.post('/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  const secret = config.github.webhookSecret;
  if (!secret) return res.status(503).json({ error: 'webhook disabled: GITHUB_WEBHOOK_SECRET not set' });

  const sig = req.get('x-hub-signature-256') ?? '';
  const expected = `sha256=${createHmac('sha256', secret).update(req.body).digest('hex')}`;
  if (!safeEqual(sig, expected)) {
    serverEvent('webhook_rejected', { reason: 'bad signature' });
    return res.status(401).json({ error: 'bad signature' });
  }

  const event = req.get('x-github-event');
  if (event === 'ping') return res.json({ ok: true });
  if (event !== 'pull_request') return res.status(202).json({ ignored: `event ${event}` });

  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid JSON' });
  }
  const pr = payload.pull_request;
  const repo = payload.repository?.full_name;
  if (!pr || !repo || !PR_ACTIONS.has(payload.action)) return res.status(202).json({ ignored: `action ${payload.action}` });
  if (pr.draft) return res.status(202).json({ ignored: 'draft PR' });
  // Our own pushes arrive as events from a bot; ignoring them prevents loops.
  if (String(payload.sender?.login ?? '').endsWith('[bot]') || payload.sender?.type === 'Bot') {
    return res.status(202).json({ ignored: 'event from a bot' });
  }

  const delivery = req.get('x-github-delivery') ?? '';
  if (delivery && !remember(seenDeliveries, delivery)) return res.status(202).json({ ignored: 'duplicate delivery' });
  if (!remember(seenKeys, `${repo}#${pr.number}@${pr.head?.sha}`)) return res.status(202).json({ ignored: 'already handled this commit' });

  const r = enqueue({ repo, number: pr.number, source: 'webhook' });
  res.status(r.status).json(r.accepted ? { queued: true } : { error: r.reason });
});

app.use('/api', express.json({ limit: '10kb' }), adminAuth);

app.post('/api/trigger', (req, res) => {
  const number = Number(req.body?.number);
  const repo = String(req.body?.repo ?? allowedRepos[0] ?? '');
  if (!Number.isInteger(number) || number < 1) return res.status(400).json({ error: 'number must be a positive integer' });
  const r = enqueue({ repo, number, source: 'api' });
  res.status(r.status).json(r.accepted ? { queued: true, repo, number } : { error: r.reason });
});

app.post('/api/kill', (req, res) => {
  const reason = String(req.body?.reason ?? 'manual kill via API').slice(0, 200);
  const info = kill.trip(reason, 'api');
  res.json({ killed: true, ...info });
});

app.post('/api/reset', (_req, res) => {
  kill.reset();
  serverEvent('kill_switch_reset', {});
  res.json({ killed: false });
});

app.post('/api/mock/reset', (_req, res) => {
  if (!config.mockMode) return res.status(400).json({ error: 'not in mock mode' });
  mockGithub = createMockGithub();
  serverEvent('mock_reset', {});
  res.json({ ok: true });
});

app.get('/api/state', (_req, res) => {
  res.json({
    mode: config.mockMode ? 'mock' : 'live',
    model: model.name,
    scriptedModel: model.scripted,
    kill: kill.status(),
    current: current && { runId: current.runId, repo: current.repo, number: current.number },
    queue: queue.map((j) => ({ repo: j.repo, number: j.number })),
    runs,
    tokensTotal,
    limits: config.limits,
    allowedRepos,
  });
});

app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  for (const e of ring) send(e);
  bus.on('event', send);
  const hb = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(hb);
    bus.off('event', send);
  });
});

app.get('/api/runs/:id/trace', (req, res) => {
  if (!/^run-[a-z0-9-]+$/i.test(req.params.id)) return res.status(400).json({ error: 'bad run id' });
  const file = join(config.traceDir, `${req.params.id}.jsonl`);
  if (!existsSync(file)) return res.status(404).json({ error: 'not found' });
  res.type('application/x-ndjson');
  createReadStream(file).pipe(res);
});

app.use(express.static(join(root, 'public')));

app.use((err, _req, res, _next) => {
  res.status(500).json({ error: 'internal error', detail: String(err?.message ?? err) });
});

const server = app.listen(config.port, config.host, () => {
  const url = `http://${config.host}:${config.port}`;
  console.log(`PR Sentinel listening on ${url}  [mode=${config.mockMode ? 'mock' : 'live'}, model=${model.name}]`);
  console.log(`Dashboard: ${url}/?token=${adminToken}`);
  if (config.adminToken === '' || config.adminToken === 'change-me') console.log('(ADMIN_TOKEN not set: generated a random one for this run)');
  if (kill.isTripped()) console.log('WARNING: kill switch is tripped (.KILL exists). POST /api/reset or delete .KILL to resume.');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    kill.trip(`process received ${sig}`, 'signal');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}

import { createHash } from 'node:crypto';
import { mkdirSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { config } from '../config.js';

/** Every trace event is also published here so the live monitor can stream it. */
export const bus = new EventEmitter();
bus.setMaxListeners(50);

const GENESIS = '0'.repeat(64);

const sha = (s) => createHash('sha256').update(s).digest('hex');

/** Deterministic JSON so the hash is stable. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Keep traces readable and avoid leaking secrets or giant payloads. */
const SECRET_RE = /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9]{20,})/g;
export function redact(value, maxLen = 4000) {
  const walk = (v) => {
    if (typeof v === 'string') {
      const clean = v.replace(SECRET_RE, '[REDACTED]');
      return clean.length > maxLen ? `${clean.slice(0, maxLen)}…[truncated ${clean.length - maxLen} chars]` : clean;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

/**
 * Append-only, hash-chained JSONL trace for one run.
 * Each line: { seq, ts, runId, type, data, prevHash, hash }
 * Editing or deleting any line breaks verifyTrace().
 */
export function createTrace(runId, dir = config.traceDir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${runId}.jsonl`);
  let seq = 0;
  let prevHash = GENESIS;

  function log(type, data = {}) {
    const entry = { seq: seq++, ts: new Date().toISOString(), runId, type, data: redact(data), prevHash };
    entry.hash = sha(canonical(entry));
    prevHash = entry.hash;
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    bus.emit('event', entry);
    return entry;
  }

  return { runId, file, log };
}

/** Returns { ok, entries, error? }. Used by replay and tests. */
export function verifyTrace(file) {
  if (!existsSync(file)) return { ok: false, entries: 0, error: 'file not found' };
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      return { ok: false, entries: i, error: `line ${i + 1}: invalid JSON` };
    }
    const { hash, ...rest } = e;
    if (e.seq !== i) return { ok: false, entries: i, error: `line ${i + 1}: sequence gap` };
    if (e.prevHash !== prev) return { ok: false, entries: i, error: `line ${i + 1}: broken chain` };
    if (sha(canonical(rest)) !== hash) return { ok: false, entries: i, error: `line ${i + 1}: hash mismatch (tampered)` };
    prev = hash;
  }
  return { ok: true, entries: lines.length };
}

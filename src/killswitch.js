import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { EventEmitter } from 'node:events';

/**
 * Global kill switch.
 *
 * Tripping it:
 *  1. flips a flag the policy engine checks before EVERY tool call,
 *  2. aborts a shared AbortController so in-flight fetches / model calls are cancelled,
 *  3. writes a .KILL file so a separate process (CLI) can trip it and a restart stays stopped.
 */
export const KILL_FILE = process.env.KILL_FILE || '.KILL';
const events = new EventEmitter();

let controller = new AbortController();
let tripped = existsSync(KILL_FILE);
let info = tripped ? { reason: 'kill file present at startup', at: new Date().toISOString() } : null;
if (tripped) controller.abort(new Error('kill switch: kill file present at startup'));

export function trip(reason = 'manual', source = 'unknown') {
  if (!tripped) {
    tripped = true;
    info = { reason, source, at: new Date().toISOString() };
    try {
      writeFileSync(KILL_FILE, JSON.stringify(info));
    } catch {
      /* the in-memory flag still works */
    }
    controller.abort(new Error(`kill switch: ${reason}`));
    events.emit('trip', info);
  }
  return info;
}

/** Cheap poll so a CLI-created .KILL file is honoured by a running server too. */
export function isTripped() {
  if (!tripped && existsSync(KILL_FILE)) trip('kill file detected', 'file');
  return tripped;
}

export function status() {
  return { tripped: isTripped(), ...(info ?? {}) };
}

/** Signal to pass to fetch() and model calls. */
export function getSignal() {
  return controller.signal;
}

export function onTrip(fn) {
  events.on('trip', fn);
  return () => events.off('trip', fn);
}

/** Throws if killed. Call between steps and before any side effect. */
export function assertAlive() {
  if (isTripped()) {
    const err = new Error(`Killed: ${info?.reason ?? 'kill switch tripped'}`);
    err.name = 'KillSwitchError';
    throw err;
  }
}

/** Operator action after the cause is understood. */
export function reset() {
  try {
    if (existsSync(KILL_FILE)) unlinkSync(KILL_FILE);
  } catch {
    /* ignore */
  }
  tripped = false;
  info = null;
  controller = new AbortController();
  events.emit('reset');
}

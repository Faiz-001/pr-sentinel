import { writeFileSync } from 'node:fs';
import { config } from '../config.js';
import { KILL_FILE } from '../killswitch.js';

/**
 * Emergency stop from a terminal.
 * 1. Writes .KILL so the server (and any restart) stops immediately.
 * 2. Also calls the API so in-flight work is aborted right now.
 */
const reason = process.argv.slice(2).join(' ') || 'manual kill via CLI';
writeFileSync(KILL_FILE, JSON.stringify({ reason, source: 'cli', at: new Date().toISOString() }));
console.log(`${KILL_FILE} written`);

try {
  const res = await fetch(`http://${config.host}:${config.port}/api/kill`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.adminToken}` },
    body: JSON.stringify({ reason }),
    signal: AbortSignal.timeout(3000),
  });
  console.log(res.ok ? 'server acknowledged the kill' : `server replied ${res.status} (the .KILL file will still stop it within 1s)`);
} catch {
  console.log('server not reachable; the .KILL file will stop it when it next checks');
}

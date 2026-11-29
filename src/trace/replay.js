import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { verifyTrace } from './logger.js';

/**
 * Reconstruct a run from its trace. Usage: npm run replay -- run-001   (or a path to a .jsonl file)
 * Verifies the hash chain first, then prints what the agent saw, decided and did.
 */
const arg = process.argv[2];
if (!arg) {
  console.error('usage: npm run replay -- <run-id | path/to/trace.jsonl>');
  process.exit(2);
}
const file = existsSync(arg) ? arg : join(config.traceDir, `${arg}.jsonl`);
const check = verifyTrace(file);
console.log(`Trace: ${file}`);
console.log(check.ok ? `Integrity: OK (${check.entries} entries, hash chain intact)` : `Integrity: FAILED at ${check.error}`);
if (!check.ok) process.exit(1);

const short = (v, n = 110) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const stats = { tools: {}, blocked: 0, retries: 0, injection: 0, writes: [] };

for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
  const e = JSON.parse(line);
  const t = e.ts.slice(11, 23);
  const d = e.data;
  let msg;
  switch (e.type) {
    case 'run_started': msg = `START ${d.repo}#${d.number} model=${d.model}${d.scriptedModel ? ' (scripted, not an LLM)' : ''} github=${d.githubClient}`; break;
    case 'step_started': msg = `step ${d.step} (tokens so far ${d.tokensSoFar}${d.tainted ? ', TAINTED' : ''})`; break;
    case 'model_response': msg = `model decided: ${d.calls.map((c) => c.name).join(', ') || '(text only)'}${d.text ? ` | said: ${short(d.text, 80)}` : ''}`; break;
    case 'tool_requested': msg = `  tool call  ${d.tool} ${short(d.args, 90)}`; stats.tools[d.tool] = (stats.tools[d.tool] ?? 0) + 1; break;
    case 'policy_decision':
      msg = `  policy     ${d.tool}: ${d.decision.toUpperCase()} [${d.rule}]${d.reason ? ` ${d.reason}` : ''}`;
      if (d.decision !== 'allow') stats.blocked += 1;
      break;
    case 'tool_result': msg = `  result     ${d.tool}: ${d.ok ? 'ok' : 'FAILED'} ${short(d.ok ? d.result : d.error, 90)}`; if (d.ok && ['post_review', 'add_label', 'push_fix'].includes(d.tool)) stats.writes.push(d.tool); break;
    case 'tool_retry': case 'retry': msg = `  retry      ${d.tool ?? d.what} attempt ${d.attempt} in ${d.delayMs}ms (${short(d.error, 60)})`; stats.retries += 1; break;
    case 'injection_flagged': msg = `  INJECTION  ${d.source}: ${d.hits.map((h) => h.id).join(', ')}`; stats.injection += 1; break;
    case 'final_report': msg = `REPORT ${d.outcome} risk=${d.risk} injection_suspected=${d.injection_suspected} | ${short(d.summary, 100)}`; break;
    case 'escalating': msg = `ESCALATING to a human (${d.reason})`; break;
    case 'run_killed': msg = `KILLED at step ${d.step ?? '?'}: ${d.error}`; break;
    case 'run_finished': msg = `FINISH outcome=${d.outcome} steps=${d.steps} tokens=${d.tokens} ${d.durationMs}ms`; break;
    default: msg = `${e.type} ${short(d, 100)}`;
  }
  console.log(`${String(e.seq).padStart(3)} ${t}  ${msg}`);
}
console.log(`\nSummary: tools=${JSON.stringify(stats.tools)} blocked_by_policy=${stats.blocked} retries=${stats.retries} injection_flags=${stats.injection} writes=[${stats.writes.join(', ')}]`);

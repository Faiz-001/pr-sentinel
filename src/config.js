import 'dotenv/config';

const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes'].includes(String(v).toLowerCase()));
const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const list = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const env = process.env;

export const config = Object.freeze({
  mockMode: bool(env.MOCK_MODE, true),
  port: int(env.PORT, 3000),
  host: env.HOST || '127.0.0.1',
  adminToken: env.ADMIN_TOKEN ?? '',
  gemini: Object.freeze({
    apiKey: env.GEMINI_API_KEY ?? '',
    model: env.GEMINI_MODEL || 'gemini-2.5-flash',
  }),
  github: Object.freeze({
    token: env.GITHUB_TOKEN ?? '',
    webhookSecret: env.GITHUB_WEBHOOK_SECRET ?? '',
    allowedRepos: Object.freeze(list(env.ALLOWED_REPOS)),
  }),
  limits: Object.freeze({
    maxSteps: int(env.MAX_STEPS, 12),
    maxToolCalls: int(env.MAX_TOOL_CALLS, 30),
    maxRunSeconds: int(env.MAX_RUN_SECONDS, 240),
    ciWaitSeconds: int(env.CI_WAIT_SECONDS, 90),
    maxTokensPerRun: int(env.MAX_TOKENS_PER_RUN, 60000),
    maxDiffChars: int(env.MAX_DIFF_CHARS, 60000),
  }),
  traceDir: env.TRACE_DIR || 'traces',
});

/** Fail fast on a misconfigured live run. Mock mode needs nothing. */
export function assertConfig(cfg = config) {
  const problems = [];
  if (!cfg.mockMode) {
    // In mock mode the server generates a random token at startup instead.
    if (!cfg.adminToken || cfg.adminToken === 'change-me') {
      problems.push('ADMIN_TOKEN must be set to a non-default value');
    }
    if (!cfg.gemini.apiKey) problems.push('GEMINI_API_KEY is required when MOCK_MODE=false');
    if (!cfg.github.token) problems.push('GITHUB_TOKEN is required when MOCK_MODE=false');
    if (!cfg.github.webhookSecret) problems.push('GITHUB_WEBHOOK_SECRET is required when MOCK_MODE=false');
    if (cfg.github.allowedRepos.length === 0) problems.push('ALLOWED_REPOS must list at least one owner/repo');
  }
  if (problems.length) {
    throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }
}
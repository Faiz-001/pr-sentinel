import { config } from '../config.js';

// Usage: npm run trigger -- <pr number> [owner/repo]   (needs ADMIN_TOKEN in .env, or pass TOKEN=...)
const [number, repo] = process.argv.slice(2);
if (!number) {
  console.error('usage: npm run trigger -- <pr number> [owner/repo]');
  process.exit(2);
}
const token = process.env.TOKEN || config.adminToken;
const res = await fetch(`http://${config.host}:${config.port}/api/trigger`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ number: Number(number), ...(repo ? { repo } : {}) }),
});
console.log(res.status, await res.text());
process.exit(res.ok ? 0 : 1);

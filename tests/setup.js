// Import this FIRST in every test file. Each test process gets its own kill file so
// node --test can run files in parallel without one test tripping another's kill switch.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.KILL_FILE = join(tmpdir(), `pr-sentinel-kill-${process.pid}`);
process.env.MOCK_MODE = 'true';

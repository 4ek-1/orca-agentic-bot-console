import { readFileSync } from 'node:fs';
import path from 'node:path';

// This intentionally catches the guard error. The parent suite wrapper must
// still fail the run after observing the refusal in its private guard log.
try {
  readFileSync(path.join(process.env.OABC_REAL_BOTS_ROOT, 'wrapper-probe-missing.json'));
} catch {
  // The wrapper's log is the assertion under test.
}

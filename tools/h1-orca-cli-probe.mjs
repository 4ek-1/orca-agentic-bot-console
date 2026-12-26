// Item 283 H2: proves whether the real Orca CLI is reachable through the same
// lookup the server uses. `src/adapters/orca-cli.ts` runs `execFile('orca', ...)`
// and the OS resolves it through PATH (and PATHEXT on Windows); this probe runs
// the identical lookup with the caller's PATH and reports one JSON line.
//
// Usage: node tools/h1-orca-cli-probe.mjs [orca]
//
// The host writes a fresh random challenge (a nonce) to stdin. Echoing that
// exact nonce back is the proof that this module produced the result: a Node
// preload that prints a canned ENOENT and exits before this entry point cannot
// know it without consuming stdin, and if it consumes stdin there is nothing
// left for this module. The host also strips NODE_OPTIONS/NODE_PATH from the
// child environment, so a caller preload never loads here at all.
//
// Exit code is always 0 when the probe itself ran; the JSON `reachable` field
// carries the answer. A non-zero exit means the probe could not run at all.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';

const file = process.argv[2] || 'orca';

let nonce = '';
try {
  nonce = readFileSync(0, 'utf8').trim();
} catch {
  nonce = '';
}
if (!nonce) {
  console.error('h1-orca-cli-probe: no nonce challenge on stdin; refusing to report');
  process.exit(2);
}

// Direct evidence that the child environment carried no Node preload/loader
// variable. The host requires this to be boolean false.
const nodeOptionsPresent = process.env.NODE_OPTIONS !== undefined;

function report(fields) {
  console.log(JSON.stringify({
    probe: 'h1-orca-cli-probe',
    nonce,
    nodeOptionsPresent,
    ...fields,
  }));
  process.exit(0);
}

execFile(file, ['--version'], { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
  if (error) {
    // ENOENT means the lookup found nothing; any other error means a process
    // was actually started (reachable), even when the CLI exited non-zero.
    const reachable = error.code !== 'ENOENT';
    report({
      reachable,
      code: typeof error.code === 'string' ? error.code : null,
      message: String(error.message || '').split('\n')[0].slice(0, 200),
      stdout: String(stdout || '').slice(0, 200),
      stderr: String(stderr || '').slice(0, 200),
    });
    return;
  }
  report({
    reachable: true,
    code: null,
    message: '',
    stdout: String(stdout || '').slice(0, 200),
    stderr: String(stderr || '').slice(0, 200),
  });
});

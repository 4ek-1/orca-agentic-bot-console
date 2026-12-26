import { spawn } from 'node:child_process';
import path from 'node:path';
import { getSuiteTempRoot } from './suite-temp-dirs.mjs';

// Starts a detached holder that keeps this run's root as its working directory
// and exits on its own after 20 s, or as soon as a `release.txt` appears in the
// root. The wrapper must warn that the run root was retained (run ID and
// relative entry) without failing the suite result; the control runner writes
// that release file and retries deletion, without signalling any PID.
const root = getSuiteTempRoot();
const releaseFile = path.join(root, 'release.txt');
const holderScript = [
  `const fs = require('node:fs');`,
  `const path = require('node:path');`,
  `process.chdir(${JSON.stringify(root)});`,
  `const release = ${JSON.stringify(releaseFile)};`,
  `const deadline = Date.now() + 20000;`,
  `const timer = setInterval(() => {`,
  `  if (fs.existsSync(release) || Date.now() >= deadline) { clearInterval(timer); process.exit(0); }`,
  `}, 250);`,
].join('\n');
const holder = spawn(process.execPath, ['-e', holderScript], {
  stdio: 'ignore',
  windowsHide: true,
  detached: true,
});
holder.unref();
await new Promise((resolve) => setTimeout(resolve, 1_500));

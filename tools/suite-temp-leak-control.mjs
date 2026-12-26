import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { getSuiteTempRoot } from './suite-temp-dirs.mjs';

// Deliberately creates one unregistered directory inside the run root and
// exits 0: the post-suite wrapper must report the leftover directory as a
// warning without failing the suite result.
const dir = await mkdtemp(path.join(getSuiteTempRoot(), 'oabc-suite-leak-control-'));
console.log(dir);

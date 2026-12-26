// Remove a build output directory before compiling, so stale test artifacts can
// never leak into a production bundle.
import { rmSync } from 'node:fs';
import path from 'node:path';

const target = process.argv[2] ?? 'dist';
rmSync(path.resolve(target), { recursive: true, force: true });

// Prepack entrypoint: fail closed if the npm package would contain anything
// outside the shared exact allowlist. This deliberately never invokes
// `npm pack`, so it is safe to run from the `prepack` lifecycle without
// recursion. Tauri's beforeBuild command runs it as well.
import path from 'node:path';
import { ArtifactTreeError, verifyPackageLayout } from './artifact-tree.mjs';

const root = path.resolve(import.meta.dirname, '..');

try {
  const result = verifyPackageLayout(root);
  const message = `production package check OK (${result.files} entries: `
    + `${result.distFiles} dist, ${result.publicFiles} public, `
    + `${result.scriptFiles} scripts, ${result.rootFiles} root)`;
  // `npm pack --json` merges lifecycle stdout into its JSON stream. Keep the
  // prepack success line on stderr so machine output stays parseable.
  if (process.env.npm_lifecycle_event === 'prepack') {
    console.error(message);
  } else {
    console.log(message);
  }
} catch (error) {
  if (error instanceof ArtifactTreeError) {
    console.error(`production package check failed: ${error.code}${error.detail ? ` (${error.detail})` : ''}`);
  } else {
    console.error('production package check failed: unexpected-error');
  }
  process.exit(1);
}

import path from 'node:path';
import { createSuiteTempDirSync } from './test-temp-dirs';

// Import this before any module that resolves os.homedir() (Store defaults,
// policy allowed roots). It keeps every default settings path under the suite
// temp root, so a test that reads a default source file can never open the
// owner's real ~/.orca. The bots-path guard resolves the real path in its
// preload, before this override.
const home = createSuiteTempDirSync('orca-test-home-');
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = path.join(home, '.config');

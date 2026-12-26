// Build the Windows app with the owner's home directory remapped out of the
// compile paths (release binaries must not embed `%USERPROFILE%`).
//
//   node scripts/tauri-build.mjs             signed release build (updater artifacts on)
//   node scripts/tauri-build.mjs --unsigned  local build (no updater artifacts/keys)
//
// The signed build needs TAURI_SIGNING_PRIVATE_KEY (and its password when set).
//
// Swap-helper pin ordering invariant:
// - Tauri CLI runs `build.beforeBundleCommand` before the bundler starts. That
//   hook hashes `src-tauri/target/release/orca-console.exe` into
//   `oabc-swap-helper-pin.json`, which the bundler ships as
//   `server/oabc-swap-helper-pin.json`.
// - By default the bundler then rewrites the main executable's bundle-type
//   marker in place (`patch_binary`) before packaging it for NSIS, and
//   Authenticode signing, if configured, also rewrites the executable after the
//   hook. Either rewrite would make the packaged executable differ from the
//   pinned bytes, so the installed helper would be rejected as
//   `helper-unverified`.
// - This launcher therefore always passes `--no-binary-patching` (Tauri CLI
//   2.13.1), so the executable bundled for NSIS is byte-for-byte the file the
//   hook pinned. Only one Windows bundle type (NSIS) is shipped, so the
//   per-bundle-type marker is not needed.
// - Authenticode signing (`bundle.windows.certificateThumbprint` or
//   `bundle.windows.signCommand`) is rejected fail-closed here. If it is
//   enabled later, the pin must be generated strictly after signing instead.
// - Cargo target/output-directory overrides (any `CARGO_*TARGET*` env such as
//   `CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET`, `CARGO_BUILD_TARGET_DIR`, CLI
//   `--target`/`-t`/`--target-dir`, `build.target-dir`/`build.target` and the
//   top-level `include` key in `.cargo/config.toml`/`.cargo/config` under repo
//   root, `src-tauri/`, every parent directory up to the filesystem root,
//   `CARGO_HOME` or the user cargo home) are rejected fail-closed so the hook
//   always hashes the default target/release binary.
// - `--no-sign` is deliberately not passed: it would also skip updater artifact
//   signing (`.sig`), which is distinct from Authenticode signing of the exe.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TAURI_BUILD_COMMAND,
  TAURI_WINDOWS_PLATFORM_CONFIG_JSON,
  TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED,
  findAuthenticodeSigningKeys,
  findAuthenticodeSigningKeysDeep,
  findAuthenticodeSigningKeysInConfigText,
  inspectTauriWindowsPlatformConfig,
} from './artifact-rules.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');

function authenticodeSigningError(where, signingKeys) {
  return new Error(
    `Authenticode signing is configured in ${where} (${signingKeys.join(', ')}); it rewrites the packaged executable after beforeBundleCommand and would invalidate the swap-helper pin. `
      + 'Disable it or generate the pin strictly after signing.',
  );
}

/**
 * Fail closed unless the optional Windows platform config overlay is absent or
 * is a valid JSON object without Authenticode signing keys. Tauri CLI merges
 * `tauri.windows.conf.json` over `tauri.conf.json` before bundling, so it is
 * part of the signing surface. JSON5/TOML overlays (including the
 * `Tauri.windows.toml` filename Tauri Utils loads) cannot be parsed here and
 * are rejected outright.
 */
export function assertTauriWindowsPlatformConfig(tauriDir) {
  for (const name of TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED) {
    if (fs.existsSync(path.join(tauriDir, name))) {
      throw new Error(
        `Unsupported Tauri Windows platform config ${name} is present; refusing to build because only ${TAURI_WINDOWS_PLATFORM_CONFIG_JSON} can be verified for Authenticode signing.`,
      );
    }
  }
  const configPath = path.join(tauriDir, TAURI_WINDOWS_PLATFORM_CONFIG_JSON);
  let source = null;
  if (fs.existsSync(configPath)) {
    try {
      source = fs.readFileSync(configPath, 'utf8');
    } catch {
      throw new Error(
        `Could not read ${TAURI_WINDOWS_PLATFORM_CONFIG_JSON}; refusing to build (fail-closed).`,
      );
    }
  }
  const inspected = inspectTauriWindowsPlatformConfig(source);
  if (!inspected.ok) {
    if (inspected.reason === 'tauri-authenticode-signing-configured') {
      throw authenticodeSigningError(TAURI_WINDOWS_PLATFORM_CONFIG_JSON, inspected.signingKeys);
    }
    throw new Error(
      `Tauri Windows platform config ${TAURI_WINDOWS_PLATFORM_CONFIG_JSON} is invalid (${inspected.reason}); refusing to build (fail-closed).`,
    );
  }
}

export function readTauriConfig(rootDir = projectRoot) {
  const tauriDir = path.join(rootDir, 'src-tauri');
  const config = JSON.parse(fs.readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8'));
  assertTauriWindowsPlatformConfig(tauriDir);
  return config;
}

function collectTauriCliConfigValues(cliArgs) {
  const values = [];
  const args = [...cliArgs];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--') break;
    if (argument === '--config' || argument === '-c') {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error('CLI --config requires a value; refusing to build (fail-closed).');
      }
      values.push(value);
      index += 1;
    } else if (argument.startsWith('--config=')) {
      values.push(argument.slice('--config='.length));
    } else if (argument.startsWith('-c=')) {
      values.push(argument.slice('-c='.length));
    } else if (argument.startsWith('-c') && argument.length > 2) {
      values.push(argument.slice(2));
    }
  }
  return values;
}

function inspectCliConfigSource(value, label) {
  const directKeys = findAuthenticodeSigningKeysInConfigText(value);
  if (directKeys.length > 0) {
    throw authenticodeSigningError(label, directKeys);
  }
}

const CARGO_TARGET_ENV_PATTERN = /^CARGO_.*TARGET/i;
const CARGO_TARGET_CLI_OVERRIDES = new Set(['--target', '-t', '--target-dir']);
const CARGO_CONFIG_FILES = ['config.toml', 'config'];
const CARGO_CONFIG_REDIRECT_KEYS = ['target-dir', 'target'];

function cargoTargetOverrideError(detail) {
  return new Error(
    `Cargo target/output-directory override ${detail} is not supported; the swap-helper pin hashes the default `
      + 'src-tauri/target/release/orca-console.exe path, so refusing to build (fail-closed).',
  );
}

function cargoConfigIncludeError(label) {
  return new Error(
    `Cargo config ${label} sets the include key, which can pull in another config that redirects `
      + 'build.target-dir/build.target; refusing to build (fail-closed).',
  );
}

class CargoTomlParseError extends Error {}

/**
 * Minimal strict TOML parser used only to validate Cargo config files without
 * a runtime dependency. Returns nested null-prototype objects. Any syntax it
 * cannot handle (including array-of-tables headers) throws fail-closed.
 */
function parseCargoTomlDocument(source) {
  if (typeof source !== 'string') throw new CargoTomlParseError('source');
  let pos = 0;
  const length = source.length;
  const root = Object.create(null);
  let currentTable = root;
  // Cargo-compatible table state: explicit `[header]` tables and tables
  // defined/used by dotted keys cannot be reopened, while tables created
  // implicitly as header super-tables can still be declared later. Inline
  // tables are sealed and can never be extended.
  const headerDefined = new WeakSet();
  const dottedDefined = new WeakSet();
  const sealed = new WeakSet();
  const fail = () => {
    throw new CargoTomlParseError('invalid TOML');
  };
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const isTable = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const skipSpaces = () => {
    while (pos < length && (source[pos] === ' ' || source[pos] === '\t')) pos += 1;
  };
  const skipLineComment = () => {
    if (source[pos] !== '#') return;
    while (pos < length && source[pos] !== '\n' && source[pos] !== '\r') {
      const code = source.charCodeAt(pos);
      if (code < 0x20 && code !== 0x09) fail();
      pos += 1;
    }
  };
  const consumeNewline = () => {
    if (source[pos] === '\r') {
      if (source[pos + 1] !== '\n') fail();
      pos += 2;
      return;
    }
    if (source[pos] === '\n') {
      pos += 1;
      return;
    }
    fail();
  };
  const skipTrivia = () => {
    for (;;) {
      skipSpaces();
      skipLineComment();
      if (source[pos] === '\n' || source[pos] === '\r') {
        consumeNewline();
        continue;
      }
      break;
    }
  };
  const finishLine = () => {
    skipSpaces();
    skipLineComment();
    if (pos >= length) return;
    if (source[pos] === '\n' || source[pos] === '\r') {
      consumeNewline();
      return;
    }
    fail();
  };
  const parseHex = (digits) => {
    const slice = source.slice(pos, pos + digits);
    if (slice.length !== digits || !/^[0-9a-fA-F]+$/.test(slice)) fail();
    const value = Number.parseInt(slice, 16);
    if (!Number.isFinite(value) || value > 0x10ffff) fail();
    pos += digits;
    return String.fromCodePoint(value);
  };
  const parseEscape = () => {
    pos += 1;
    const esc = source[pos];
    pos += 1;
    switch (esc) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u': return parseHex(4);
      case 'U': return parseHex(8);
      default: fail();
    }
  };
  const parseBasicString = () => {
    if (source.startsWith('"""', pos)) {
      pos += 3;
      if (source[pos] === '\r' && source[pos + 1] === '\n') pos += 2;
      else if (source[pos] === '\n') pos += 1;
      let out = '';
      for (;;) {
        if (pos >= length) fail();
        if (source.startsWith('"""', pos)) {
          pos += 3;
          return out;
        }
        const ch = source[pos];
        if (ch === '\\') {
          let look = pos + 1;
          while (look < length && (source[look] === ' ' || source[look] === '\t')) look += 1;
          if (source[look] === '\n' || (source[look] === '\r' && source[look + 1] === '\n')) {
            pos = look;
            while (pos < length && (
              source[pos] === '\n' || source[pos] === '\r' || source[pos] === ' ' || source[pos] === '\t'
            )) {
              if (source[pos] === '\r') {
                if (source[pos + 1] !== '\n') fail();
                pos += 2;
              } else {
                pos += 1;
              }
            }
            continue;
          }
          out += parseEscape();
          continue;
        }
        if (ch === '\r') {
          if (source[pos + 1] !== '\n') fail();
          out += '\n';
          pos += 2;
          continue;
        }
        const code = source.charCodeAt(pos);
        if (code < 0x20 && ch !== '\n' && ch !== '\t') fail();
        out += ch;
        pos += 1;
      }
    }
    pos += 1;
    let out = '';
    for (;;) {
      if (pos >= length) fail();
      const ch = source[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === '\n' || ch === '\r') fail();
      if (ch === '\\') {
        out += parseEscape();
        continue;
      }
      const code = source.charCodeAt(pos);
      if (code < 0x20 && ch !== '\t') fail();
      out += ch;
      pos += 1;
    }
  };
  const parseLiteralString = () => {
    if (source.startsWith("'''", pos)) {
      pos += 3;
      if (source[pos] === '\r' && source[pos + 1] === '\n') pos += 2;
      else if (source[pos] === '\n') pos += 1;
      const start = pos;
      for (;;) {
        if (pos >= length) fail();
        if (source.startsWith("'''", pos)) {
          const value = source.slice(start, pos).replace(/\r\n/g, '\n');
          pos += 3;
          return value;
        }
        const ch = source[pos];
        if (ch === '\r') {
          if (source[pos + 1] !== '\n') fail();
          pos += 2;
          continue;
        }
        const code = source.charCodeAt(pos);
        if (code < 0x20 && ch !== '\n' && ch !== '\t') fail();
        pos += 1;
      }
    }
    pos += 1;
    let out = '';
    for (;;) {
      if (pos >= length) fail();
      const ch = source[pos];
      if (ch === "'") {
        pos += 1;
        return out;
      }
      if (ch === '\n' || ch === '\r') fail();
      const code = source.charCodeAt(pos);
      if (code < 0x20 && ch !== '\t') fail();
      out += ch;
      pos += 1;
    }
  };
  const parseKeySegment = () => {
    const ch = source[pos];
    if (ch === '"') {
      if (source.startsWith('"""', pos)) fail();
      return parseBasicString();
    }
    if (ch === "'") {
      if (source.startsWith("'''", pos)) fail();
      return parseLiteralString();
    }
    const match = /^[A-Za-z0-9_-]+/.exec(source.slice(pos));
    if (!match) fail();
    pos += match[0].length;
    return match[0];
  };
  const parseKeyPath = () => {
    const parts = [];
    for (;;) {
      skipSpaces();
      parts.push(parseKeySegment());
      skipSpaces();
      if (source[pos] === '.') {
        pos += 1;
        continue;
      }
      return parts;
    }
  };
  const setKeyPath = (target, parts, value) => {
    let table = target;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const key = parts[index];
      if (!hasOwn(table, key)) {
        const child = Object.create(null);
        table[key] = child;
        dottedDefined.add(child);
        table = child;
        continue;
      }
      const child = table[key];
      if (!isTable(child) || sealed.has(child) || headerDefined.has(child)) fail();
      dottedDefined.add(child);
      table = child;
    }
    const last = parts[parts.length - 1];
    if (hasOwn(table, last)) fail();
    table[last] = value;
  };
  const parseBareValueToken = () => {
    const start = pos;
    while (pos < length && !/[ \t\r\n,\]}#]/.test(source[pos])) pos += 1;
    const token = source.slice(start, pos);
    if (token.length === 0) fail();
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (/^[+-]?(?:inf|nan)$/.test(token)) return token;
    if (/^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(token)) return Number(token.replace(/_/g, ''));
    if (/^0o[0-7](?:_?[0-7])*$/.test(token)) return Number(token.replace(/_/g, ''));
    if (/^0b[01](?:_?[01])*$/.test(token)) return Number(token.replace(/_/g, ''));
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(token)) return Number(token.replace(/_/g, ''));
    if (
      /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)$/.test(token)
      || /^[+-]?(?:0|[1-9](?:_?[0-9])*)\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/.test(token)
    ) {
      return Number(token.replace(/_/g, ''));
    }
    if (
      /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/.test(token)
      || /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(token)
    ) {
      return token;
    }
    fail();
  };
  const parseValue = () => {
    skipSpaces();
    if (pos >= length) fail();
    const ch = source[pos];
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    if (ch === '[') {
      pos += 1;
      const array = [];
      for (;;) {
        skipTrivia();
        if (source[pos] === ']') {
          pos += 1;
          return array;
        }
        array.push(parseValue());
        skipTrivia();
        if (source[pos] === ',') {
          pos += 1;
          continue;
        }
        if (source[pos] === ']') {
          pos += 1;
          return array;
        }
        fail();
      }
    }
    if (ch === '{') {
      pos += 1;
      const table = Object.create(null);
      skipSpaces();
      if (source[pos] === '}') {
        pos += 1;
        sealed.add(table);
        return table;
      }
      for (;;) {
        skipSpaces();
        const keyPath = parseKeyPath();
        skipSpaces();
        if (source[pos] !== '=') fail();
        pos += 1;
        skipSpaces();
        const value = parseValue();
        setKeyPath(table, keyPath, value);
        skipSpaces();
        if (source[pos] === ',') {
          pos += 1;
          skipSpaces();
          if (source[pos] === '}') fail();
          continue;
        }
        if (source[pos] === '}') {
          pos += 1;
          sealed.add(table);
          return table;
        }
        fail();
      }
    }
    return parseBareValueToken();
  };
  const resolveTablePath = (parts) => {
    let table = root;
    for (const key of parts) {
      if (!hasOwn(table, key)) {
        const child = Object.create(null);
        table[key] = child;
        table = child;
        continue;
      }
      const child = table[key];
      if (!isTable(child)) fail();
      // Inline tables are immutable: no header may traverse or extend them.
      if (sealed.has(child)) fail();
      table = child;
    }
    if (headerDefined.has(table) || dottedDefined.has(table)) fail();
    headerDefined.add(table);
    return table;
  };
  for (;;) {
    skipTrivia();
    if (pos >= length) break;
    if (source[pos] === '[') {
      if (source[pos + 1] === '[') fail();
      pos += 1;
      const keyPath = parseKeyPath();
      skipSpaces();
      if (source[pos] !== ']') fail();
      pos += 1;
      currentTable = resolveTablePath(keyPath);
      finishLine();
    } else {
      const keyPath = parseKeyPath();
      skipSpaces();
      if (source[pos] !== '=') fail();
      pos += 1;
      skipSpaces();
      const value = parseValue();
      setKeyPath(currentTable, keyPath, value);
      finishLine();
    }
  }
  return root;
}

function inspectCargoConfigText(source, label) {
  let parsed;
  try {
    parsed = parseCargoTomlDocument(source);
  } catch {
    throw new Error(
      `Cargo config ${label} is invalid TOML; refusing to build (fail-closed).`,
    );
  }
  // Cargo's top-level `include` (string or array, written literally, dotted or
  // quoted) pulls in extra configuration files that are not inspected here, so
  // an included file could redirect build.target-dir/build.target. Reject any
  // `include` key fail-closed regardless of its value shape.
  if (Object.prototype.hasOwnProperty.call(parsed, 'include')) {
    throw cargoConfigIncludeError(label);
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'build')) return;
  const build = parsed.build;
  if (build === null || typeof build !== 'object' || Array.isArray(build)) {
    throw new Error(
      `Cargo config ${label} has a non-table build value; refusing to build (fail-closed).`,
    );
  }
  const redirects = CARGO_CONFIG_REDIRECT_KEYS.filter((key) => (
    Object.prototype.hasOwnProperty.call(build, key)
  )).map((key) => `build.${key}`);
  if (redirects.length > 0) {
    throw cargoTargetOverrideError(`Cargo config ${label} sets ${redirects.join(', ')}`);
  }
}

function inspectCargoConfigFile(filePath, label) {
  let stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch (error) {
    const code = error && error.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw new Error(`Cargo config ${label} could not be read; refusing to build (fail-closed).`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(
      `Cargo config ${label} is not a regular file; refusing to build (fail-closed).`,
    );
  }
  let source;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`Cargo config ${label} could not be read; refusing to build (fail-closed).`);
  }
  inspectCargoConfigText(source, label);
}

function inspectCargoConfigDirectories(rootDir, env) {
  const dirs = [];
  const seen = new Set();
  const add = (dir, label) => {
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push({ dir: resolved, label });
  };
  const addParentCargoDirectories = (startDir, startLabel) => {
    let dir = path.dirname(startDir);
    for (;;) {
      add(path.join(dir, '.cargo'), `${startLabel} parent ${dir}`);
      const parent = path.dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
  };
  const root = path.resolve(rootDir);
  add(path.join(root, '.cargo'), 'repo-root .cargo');
  add(path.join(root, 'src-tauri', '.cargo'), 'src-tauri .cargo');
  // Cargo searches `.cargo/config.toml` / `.cargo/config` in the start
  // directory and every ancestor up to the filesystem root, so a config above
  // the repository can still redirect build.target-dir/build.target.
  addParentCargoDirectories(root, 'repo-root');
  addParentCargoDirectories(path.join(root, 'src-tauri'), 'src-tauri');
  const cargoHome = typeof env.CARGO_HOME === 'string' ? env.CARGO_HOME.trim() : '';
  if (cargoHome.length > 0) {
    add(path.resolve(root, cargoHome), 'CARGO_HOME');
  } else {
    for (const envName of ['USERPROFILE', 'HOME']) {
      const home = env[envName];
      if (typeof home === 'string' && home.trim().length > 0 && path.isAbsolute(home.trim())) {
        add(path.join(home.trim(), '.cargo'), `${envName} .cargo`);
      }
    }
  }
  for (const { dir, label } of dirs) {
    for (const name of CARGO_CONFIG_FILES) {
      inspectCargoConfigFile(path.join(dir, name), `${label}/${name}`);
    }
  }
}

/**
 * Rejects any Cargo target/output-directory override fail-closed: any
 * environment variable matching `^CARGO_.*TARGET` (including `CARGO_TARGET_DIR`,
 * `CARGO_BUILD_TARGET` and `CARGO_BUILD_TARGET_DIR`), CLI `--target` / `-t` /
 * `--target-dir` (space-separated or `=` forms), and Cargo config files
 * (`.cargo/config.toml` / `.cargo/config` in the repo root and `src-tauri/`,
 * every parent directory of those up to the filesystem root, plus
 * `$CARGO_HOME` or the user cargo home) that set `build.target-dir` or
 * `build.target` or the top-level `include` key (any string/array/table,
 * dotted or quoted form) — unreadable, non-regular or invalid TOML config
 * (including duplicate table declarations or inline-table extension) fails
 * closed.
 * Such overrides can make the `beforeBundleCommand` hook pin a stale binary
 * from the default target directory (or miss the newly built one) while the
 * bundler packages a different executable, or package a binary that the
 * runtime helper pin rejects. Only the default
 * `src-tauri/target/release/orca-console.exe` output path is supported by the
 * shipped build guard.
 */
export function assertDefaultCargoTargetSettings({
  env = process.env,
  cliArgs = [],
  rootDir = projectRoot,
} = {}) {
  for (const name of Object.keys(env)) {
    if (!CARGO_TARGET_ENV_PATTERN.test(name)) continue;
    if (env[name] !== undefined) {
      throw cargoTargetOverrideError(`environment variable ${name}`);
    }
  }
  for (let index = 0; index < cliArgs.length; index += 1) {
    const argument = cliArgs[index];
    if (argument === '--config' || argument === '-c') {
      index += 1;
      continue;
    }
    if (argument === '--target' || argument === '-t' || argument === '--target-dir') {
      if (cliArgs[index + 1] === undefined) {
        throw new Error(`CLI ${argument} requires a value; refusing to build (fail-closed).`);
      }
      throw cargoTargetOverrideError(`CLI ${argument}`);
    }
    if (
      argument.startsWith('--target=')
      || argument.startsWith('--target-dir=')
      || argument.startsWith('-t=')
      || (argument.startsWith('-t') && argument.length > 2 && !argument.startsWith('--'))
    ) {
      throw cargoTargetOverrideError(`CLI ${argument.split('=')[0]}`);
    }
  }
  inspectCargoConfigDirectories(rootDir, env);
}

/**
 * Rejects `--config` / `-c` CLI overrides (inline JSON or a config file path)
 * that configure Authenticode signing. Unreadable, missing or malformed
 * overrides fail closed too.
 */
export function assertTauriCliConfigArgs(cliArgs, { cwd = process.cwd() } = {}) {
  for (const value of collectTauriCliConfigValues(cliArgs)) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('CLI --config has an empty value; refusing to build (fail-closed).');
    }
    inspectCliConfigSource(value, 'a CLI --config argument');
    const trimmed = value.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new Error('CLI --config inline value is not valid JSON; refusing to build (fail-closed).');
      }
      const parsedKeys = findAuthenticodeSigningKeysDeep(parsed);
      if (parsedKeys.length > 0) {
        throw authenticodeSigningError('a CLI --config argument', parsedKeys);
      }
      continue;
    }
    const resolved = path.resolve(cwd, value);
    let source;
    try {
      if (!fs.existsSync(resolved)) throw new Error('missing');
      source = fs.readFileSync(resolved, 'utf8');
    } catch {
      throw new Error(
        `CLI --config file could not be read (${path.basename(value)}); refusing to build (fail-closed).`,
      );
    }
    const label = `CLI --config file ${path.basename(value)}`;
    inspectCliConfigSource(source, label);
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error(
        `CLI --config file ${path.basename(value)} is not valid JSON; refusing to build (fail-closed).`,
      );
    }
    const parsedKeys = findAuthenticodeSigningKeysDeep(parsed);
    if (parsedKeys.length > 0) {
      throw authenticodeSigningError(label, parsedKeys);
    }
  }
}

export function buildTauriArgs({
  unsigned = false,
  config,
  rootDir = projectRoot,
  cliArgs = [],
  env = process.env,
} = {}) {
  const activeConfig = config ?? readTauriConfig(rootDir);
  const signingKeys = findAuthenticodeSigningKeys(activeConfig);
  if (signingKeys.length > 0) {
    throw authenticodeSigningError('tauri.conf.json', signingKeys);
  }
  assertTauriWindowsPlatformConfig(path.join(rootDir, 'src-tauri'));
  assertTauriCliConfigArgs(cliArgs);
  assertDefaultCargoTargetSettings({ env, cliArgs, rootDir });
  const configOverrides = unsigned
    ? '{"bundle":{"createUpdaterArtifacts":false}}'
    : '{"bundle":{"createUpdaterArtifacts":true}}';
  return [...TAURI_BUILD_COMMAND, '--config', configOverrides];
}

function sameExecutablePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function main() {
  const cliArgs = process.argv.slice(2);
  const unsigned = cliArgs.includes('--unsigned');
  const home = process.env.USERPROFILE || os.homedir();
  const remap = `--remap-path-prefix=${home}=/build`;
  // CARGO_ENCODED_RUSTFLAGS separates flags with 0x1f, so paths containing spaces
  // survive intact (RUSTFLAGS quoting is passed to rustc literally and never matches).
  const inherited = process.env.CARGO_ENCODED_RUSTFLAGS
    || (process.env.RUSTFLAGS || '').split(/\s+/).filter(Boolean).join('\x1f');
  const encodedRustflags = [inherited, remap].filter(Boolean).join('\x1f');

  let args;
  try {
    args = buildTauriArgs({ unsigned, cliArgs });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (!unsigned && !process.env.TAURI_SIGNING_PRIVATE_KEY) {
    console.error(
      'ต้องตั้งค่า TAURI_SIGNING_PRIVATE_KEY (และ TAURI_SIGNING_PRIVATE_KEY_PASSWORD ถ้ามี) ก่อนสร้าง release ' +
        'หรือใช้ `npm run tauri:build:unsigned` สำหรับ build ท้องถิ่น',
    );
    process.exit(1);
  }

  const child = spawn('cargo', args, {
    stdio: 'inherit',
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: encodedRustflags },
    shell: false,
  });

  child.on('error', (error) => {
    console.error(`เริ่ม cargo tauri build ไม่สำเร็จ: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
  child.on('exit', (code) => {
    process.exitCode = code ?? 1;
  });
}

if (process.argv[1] && sameExecutablePath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main();
}

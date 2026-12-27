// Shared production-artifact contract for build-time verification and the
// package regression test. Keep this file free of the forbidden identifiers it
// describes; it is itself packaged (scripts/**), so it must not add matches.
//
// The allowlists below are the complete current output of
// `npm run build` (tsc -p tsconfig.json). Update them only together with a
// deliberate source change and the handbook (docs/handbook/setup-run-test-build.md).

/** Every directory that may exist below the production dist root. */
export const DIST_DIRECTORIES = ['adapters'];

/** Every file that must exist below the production dist root, exactly. */
export const DIST_FILES = [
  'adapters/autopick.js',
  'adapters/departments.js',
  'adapters/orca-cli.js',
  'adapters/quota.js',
  'adapters/remote-access.js',
  'app.js',
  'migration.js',
  'oabc-archive-index.js',
  'oabc-backup-acl.js',
  'oabc-backup-folder.js',
  'oabc-backup-notify.js',
  'oabc-backup-restore.js',
  'oabc-backup-retention-run.js',
  'oabc-backup-retention.js',
  'oabc-backup-schedule.js',
  'oabc-backup-settings.js',
  'oabc-backup.js',
  'oabc-bot-recovery.js',
  'oabc-bot-work.js',
  'oabc-bot-write.js',
  'oabc-feature-flags.js',
  'oabc-git-guard.js',
  'oabc-live-read.js',
  'oabc-locks.js',
  'oabc-operations.js',
  'oabc-owner-view.js',
  'oabc-path-guard.js',
  'oabc-rules-conflicts.js',
  'oabc-rules-render.js',
  'oabc-rules-skills.js',
  'oabc-rules-store.js',
  'oabc-rules-target.js',
  'oabc-scaffold-apply.js',
  'oabc-scaffold-ignore-git.js',
  'oabc-secret-approvals.js',
  'oabc-settings-tools.js',
  'oabc-store.js',
  'oabc-write.js',
  'oabc-write-routes.js',
  'path-containment.js',
  'policy.js',
  'quota-policy.js',
  'rate-limit.js',
  'remote-access.js',
  'reset-password-cli.js',
  'routes.js',
  'server-v2.js',
  'server.js',
  'store.js',
  'types.js',
  'unicode-case-fold.js',
];

/** Every directory that may exist below the public root. */
export const PUBLIC_DIRECTORIES = ['assets', 'assets/brand', 'assets/fonts', 'components', 'next'];

/** Approved OABC brand assets shipped below public/assets. */
export const BRAND_ASSET_FILES = [
  'assets/brand/OABC-app-icon.png',
  'assets/brand/OABC-app-icon.svg',
  'assets/brand/OABC-logo-dark.png',
  'assets/brand/OABC-logo-dark.svg',
  'assets/brand/OABC-logo-light.png',
  'assets/brand/OABC-logo-light.svg',
  'assets/brand/OABC-splash-dark.png',
  'assets/brand/OABC-splash-dark.svg',
  'assets/brand/OABC-splash-light.png',
  'assets/brand/OABC-splash-light.svg',
  'assets/fonts/ChakraPetch-Bold.ttf',
  'assets/fonts/ChakraPetch-Medium.ttf',
  'assets/fonts/ChakraPetch-OFL.txt',
  'assets/fonts/ChakraPetch-SemiBold.ttf',
  'assets/fonts/SpaceGrotesk-OFL.txt',
  'assets/fonts/SpaceGrotesk-VariableFont_wght.ttf',
];

/** Exact Windows icon files below src-tauri/icons. */
export const TAURI_ICON_FILES = [
  '128x128.png',
  '128x128@2x.png',
  '32x32.png',
  'icon.ico',
  'icon.png',
  'tray-16.png',
  'tray-24.png',
  'tray-32.png',
];

/** Exact `bundle.icon` list in src-tauri/tauri.conf.json. */
export const TAURI_BUNDLE_ICON_FILES = [
  'icons/32x32.png',
  'icons/128x128.png',
  'icons/128x128@2x.png',
  'icons/icon.png',
  'icons/icon.ico',
];

/** Public frontend assets shipped beside dist, exactly. */
export const PUBLIC_FILES = [
  ...BRAND_ASSET_FILES,
  'app.js',
  'components/blocked-panel.js',
  'components/choice-list.js',
  'components/department-card.js',
  'components/departments-panel.js',
  'components/pairing-modal.js',
  'components/profile-editor-state.js',
  'components/qr-svg.js',
  'components/quota-strip.js',
  'components/render-gate.js',
  'components/settings-panel.js',
  'favicon.ico',
  'index.html',
  'next.html',
  'next/app.js',
  'next/art.js',
  'next/door.js',
  'next/edit.js',
  'next/find.js',
  'next/kit.js',
  'next/lang.js',
  'next/logo.js',
  'next/projects.js',
  'next/settings.js',
  'next/style.css',
  'next/team.js',
  'oabc-home-preview.json',
  'oabc.css',
  'oabc.js',
  'style.css',
];

/**
 * Exact `files` field npm is allowed to use. A prepack check (and the build
 * verifier) fail closed if package.json widens this list.
 */
export const PACKAGE_FILES_FIELD = [
  'dist/**',
  'public/**',
  'scripts/**',
  'THIRD_PARTY_NOTICES.txt',
  'README.md',
];

/** Scripts that are intentionally packaged. */
export const PACKAGED_SCRIPT_FILES = [
  'artifact-rules.mjs',
  'artifact-tree.mjs',
  'clean-dist.mjs',
  'oabc-swap-helper-pin.mjs',
  'tauri-build.mjs',
  'verify-production-dist.mjs',
  'verify-production-package.mjs',
];

/** Repository-root files npm always packs (manifest, license, notices, readme). */
export const PACKAGED_ROOT_FILES = [
  'LICENSE',
  'README.md',
  'THIRD_PARTY_NOTICES.txt',
  'package.json',
];

/**
 * Complete allowlist of package entries produced by the `files` field in
 * package.json plus npm's mandatory LICENSE/package.json entries.
 */
export const PACKAGE_FILES = [
  ...PACKAGED_ROOT_FILES,
  ...DIST_FILES.map((file) => `dist/${file}`),
  ...PUBLIC_FILES.map((file) => `public/${file}`),
  ...PACKAGED_SCRIPT_FILES.map((file) => `scripts/${file}`),
];

/** Extensions treated as executable/textual assets worth content scanning. */
export const TEXTUAL_ASSET_EXTENSIONS = [
  '.cjs',
  '.css',
  '.htm',
  '.html',
  '.js',
  '.json',
  '.map',
  '.md',
  '.mjs',
  '.svg',
  '.txt',
];

/** True when a package/public path should be content-scanned as text. */
export function isTextualAsset(file) {
  const lower = file.toLowerCase();
  return TEXTUAL_ASSET_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * True only for an exact, normalized, relative POSIX path: no drive/root/UNC
 * prefix, no backslashes, no empty/`.`/`..` segments and no duplicate slashes.
 * Both rooted drive paths (`C:/foo`) and drive-relative paths (`C:foo`) are
 * rejected by the drive-prefix check.
 */
export function isNormalizedRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false;
  if (value.includes('\\') || value.startsWith('/')) return false;
  // Reject any Windows drive prefix, rooted (`C:/foo`) or drive-relative (`C:foo`).
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * Every allowlist entry must itself be an exact normalized relative path.
 * Returns stable reason details for the first invalid entry, or null.
 */
export function findArtifactContractProblem() {
  const lists = [
    ['DIST_DIRECTORIES', DIST_DIRECTORIES],
    ['DIST_FILES', DIST_FILES],
    ['BRAND_ASSET_FILES', BRAND_ASSET_FILES],
    ['TAURI_ICON_FILES', TAURI_ICON_FILES],
    ['TAURI_BUNDLE_ICON_FILES', TAURI_BUNDLE_ICON_FILES],
    ['PUBLIC_DIRECTORIES', PUBLIC_DIRECTORIES],
    ['PUBLIC_FILES', PUBLIC_FILES],
    ['PACKAGED_SCRIPT_FILES', PACKAGED_SCRIPT_FILES],
    ['PACKAGED_ROOT_FILES', PACKAGED_ROOT_FILES],
    ['PACKAGE_FILES', PACKAGE_FILES],
  ];
  for (const [name, list] of lists) {
    const seen = new Set();
    for (const entry of list) {
      if (!isNormalizedRelativePath(entry)) return `${name}:${entry}`;
      if (seen.has(entry)) return `${name}:duplicate`;
      seen.add(entry);
    }
  }
  return null;
}

/**
 * Forbidden content identifiers. All packaged files are scanned, not only the
 * backup modules. Patterns are chosen to match operational key, signing, proof
 * and ACL/lock test hooks while leaving ordinary words such as "assign(" or
 * prose comments about "proof" alone.
 *
 * Every list below is assembled from fragments. This module is itself packaged
 * and content-scanned, so it must not contain a forbidden identifier
 * contiguously; keeping the rules fragmentary lets the package gate scan every
 * allowlisted file (including this checker) without a per-file exemption that
 * could hide real key material or executable test hooks.
 */
const fragmentToken = (...parts) => parts.join('');

export const STATIC_KEY_IDENTIFIERS = [
  fragmentToken('BACKUP_CAPABILITY_', 'PUBLIC', '_KEY'),
  fragmentToken('BACKUP_CAPABILITY_', 'PRIVATE', '_KEY'),
  fragmentToken('TEST_', 'PRIVATE_KEY'),
];

const STATIC_KEY_MATERIAL = [
  fragmentToken('MCow', 'BQYDK2Vw'),
  fragmentToken('MC4CAQAw', 'BQYDK2Vw'),
  fragmentToken('-----BEGIN ', '(?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----'),
  fragmentToken('-----BEGIN ', 'PUBLIC KEY-----'),
];

const KEY_IMPORT_IDENTIFIERS = [
  fragmentToken('create', 'PublicKey'),
  fragmentToken('create', 'PrivateKey'),
  fragmentToken('import', 'SPKI'),
  fragmentToken('import', 'PKCS8'),
  fragmentToken('generate', 'KeyPair'),
  fragmentToken('create', 'Sign'),
  fragmentToken('create', 'Verify'),
];

const PROOF_HOOK_IDENTIFIERS = [
  fragmentToken('backup', 'Capability', 'Payload'),
  fragmentToken('capability', 'Proof'),
  fragmentToken('createSynthetic', 'BackupRootCapability'),
  fragmentToken('withInjected', 'WriteFailure'),
  fragmentToken('loadBackupModule', 'WithSyntheticAcl'),
  fragmentToken('replace', 'AclModule'),
  fragmentToken('createSynthetic', 'Acl'),
  fragmentToken('grantBackup', 'RootCapability'),
  fragmentToken('createBackupRoot', 'CapabilityForTest'),
  fragmentToken('synthetic', '-test-fixture'),
];

export const ACL_HOOK_IDENTIFIERS = [
  fragmentToken('acl', 'Inspector'),
  fragmentToken('allowSynthetic', 'Acl'),
  fragmentToken('synthetic', 'Acl'),
  fragmentToken('Synthetic', 'Acl'),
];

const LOCK_HOOK_IDENTIFIERS = [
  fragmentToken('createTest', 'LockRuntime'),
  fragmentToken('acquireProcess', 'LockForTest'),
  fragmentToken('withProcess', 'LockForTest'),
  fragmentToken('acquireScheduler', 'LockForTest'),
  fragmentToken('LockIo', 'Overrides'),
];

export const FORBIDDEN_CONTENT_PATTERNS = [
  {
    code: 'static-key-identifier',
    pattern: new RegExp(`\\b(?:${STATIC_KEY_IDENTIFIERS.join('|')})\\b`),
  },
  {
    code: 'static-key-material',
    pattern: new RegExp(STATIC_KEY_MATERIAL.join('|')),
  },
  {
    code: 'key-import',
    pattern: new RegExp(`\\b(?:${KEY_IMPORT_IDENTIFIERS.join('|')})\\b`),
  },
  {
    code: 'sign-verify-call',
    pattern: /\bsubtle\.(?:sign|verify)\s*\(|\bcrypto\.(?:sign|verify)\s*\(|\b(?:sign|verify)\s*\(/,
  },
  {
    code: 'proof-hook',
    pattern: new RegExp(`\\b(?:${PROOF_HOOK_IDENTIFIERS.join('|')})\\b`),
  },
  {
    code: 'acl-test-hook',
    pattern: new RegExp(`\\b(?:${ACL_HOOK_IDENTIFIERS.join('|')})\\b`),
  },
  {
    code: 'test-lock-hook',
    pattern: new RegExp(`\\b(?:${LOCK_HOOK_IDENTIFIERS.join('|')})\\b`),
  },
];

/**
 * Exact allowlists used by the production verifier's module checks. They are
 * assembled from fragments for the same reason as the content patterns above.
 */
export const FORBIDDEN_LOCK_EXPORTS = [
  fragmentToken('createProduction', 'Runtime'),
  fragmentToken('createTest', 'LockRuntime'),
  fragmentToken('acquireProcess', 'LockForTest'),
  fragmentToken('withProcess', 'LockForTest'),
  fragmentToken('acquireScheduler', 'LockForTest'),
  fragmentToken('LockIo', 'Overrides'),
  fragmentToken('Lock', 'Io'),
  fragmentToken('Lock', 'Runtime'),
];

export const FORBIDDEN_BACKUP_EXPORTS = [
  fragmentToken('createSynthetic', 'BackupRootCapability'),
  fragmentToken('withInjected', 'WriteFailure'),
  fragmentToken('createBackupRoot', 'CapabilityForTest'),
  fragmentToken('grantBackup', 'RootCapability'),
  fragmentToken('Acl', 'Inspector'),
  fragmentToken('Acl', 'Inspection'),
  fragmentToken('backup', 'Capability', 'Payload'),
];

export const FORBIDDEN_ACL_EXPORTS = [
  fragmentToken('createSynthetic', 'Acl'),
  fragmentToken('grantBackup', 'RootCapability'),
  fragmentToken('createBackupRoot', 'CapabilityForTest'),
];

export const FORBIDDEN_BACKUP_SOURCE_TOKENS = [
  ...ACL_HOOK_IDENTIFIERS,
  fragmentToken('synthetic', '-test-fixture'),
  fragmentToken('createSynthetic', 'BackupRootCapability'),
  fragmentToken('withInjected', 'WriteFailure'),
  fragmentToken('loadBackupModule', 'WithSyntheticAcl'),
  fragmentToken('replace', 'AclModule'),
  ...STATIC_KEY_IDENTIFIERS,
  fragmentToken('MCow', 'BQYDK2Vw'),
  fragmentToken('MC4CAQAw', 'BQYDK2Vw'),
  fragmentToken('create', 'PublicKey'),
  fragmentToken('create', 'PrivateKey'),
  fragmentToken('backup', 'Capability', 'Payload'),
  fragmentToken('pro', 'of'),
  fragmentToken('sign', '('),
  fragmentToken('verify', '('),
];

export const FORBIDDEN_BACKUP_PLANNER_TOKENS = [
  fragmentToken('loadBackupModule', 'WithSyntheticAcl'),
  fragmentToken('withInjected', 'WriteFailure'),
  fragmentToken('createSynthetic', 'BackupRootCapability'),
  fragmentToken('backup', 'Capability', 'Payload'),
  fragmentToken('BACKUP_CAPABILITY_', 'PRIVATE', '_KEY'),
  fragmentToken('TEST_', 'PRIVATE_KEY'),
  fragmentToken('acl', 'Inspector'),
  fragmentToken('allowSynthetic', 'Acl'),
];

/** Returns the first forbidden rule code found in text, or null. */
export function findForbiddenContent(text) {
  for (const rule of FORBIDDEN_CONTENT_PATTERNS) {
    if (rule.pattern.test(text)) return rule.code;
  }
  return null;
}

/**
 * Tauri build subcommand shape used by `scripts/tauri-build.mjs`.
 *
 * `--no-binary-patching` is required: the Tauri CLI runs `beforeBundleCommand`
 * (which generates the swap-helper pin from the built executable) before the
 * bundler, and by default the bundler rewrites the main executable's
 * bundle-type marker in place afterwards. Disabling that rewrite keeps the
 * packaged executable byte-for-byte identical to the pinned SHA-256. Only the
 * NSIS bundle is shipped, so the per-bundle-type marker is not needed.
 */
export const TAURI_BINARY_PATCHING_DISABLED_FLAG = '--no-binary-patching';

export const TAURI_BUILD_COMMAND = [
  'tauri',
  'build',
  TAURI_BINARY_PATCHING_DISABLED_FLAG,
];

/**
 * `bundle.windows` signing keys that make the Tauri bundler run Authenticode
 * signing on the main executable after `beforeBundleCommand` (see bundler
 * `WindowsSettings::can_sign`). Any such signing rewrites the executable and
 * invalidates the pin generated by the hook, so the build launcher refuses to
 * run while they are configured.
 */
export const TAURI_AUTHENTICODE_SIGNING_KEYS = [
  'certificateThumbprint',
  'signCommand',
];

/** Returns configured Authenticode signing keys from a Tauri config object. */
export function findAuthenticodeSigningKeys(tauriConfig) {
  const windows = tauriConfig && typeof tauriConfig === 'object'
    ? tauriConfig.bundle?.windows
    : undefined;
  if (!windows || typeof windows !== 'object' || Array.isArray(windows)) return [];
  return TAURI_AUTHENTICODE_SIGNING_KEYS.filter((key) => {
    const value = windows[key];
    return value !== undefined && value !== null && value !== false && value !== '';
  });
}

/**
 * Windows platform config files Tauri CLI merges over `tauri.conf.json` before
 * validation and bundling. `tauri.windows.conf.json` is inspected; the JSON5
 * and TOML variants (including `Tauri.windows.toml`, the exact filename Tauri
 * Utils loads for the Windows TOML overlay) cannot be checked by the JSON guard
 * and must be absent.
 */
export const TAURI_WINDOWS_PLATFORM_CONFIG_JSON = 'tauri.windows.conf.json';
export const TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED = [
  'tauri.windows.conf.json5',
  'tauri.windows.conf.toml',
  'Tauri.windows.toml',
];

/**
 * Validates the optional `tauri.windows.conf.json` overlay text. `null` means
 * the file is absent. Invalid JSON, non-object roots and configured
 * Authenticode keys all fail closed because Tauri merges the overlay before
 * signing.
 */
export function inspectTauriWindowsPlatformConfig(source) {
  if (source === null || source === undefined) return { ok: true, signingKeys: [] };
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { ok: false, reason: 'tauri-windows-config-invalid', signingKeys: [] };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'tauri-windows-config-shape', signingKeys: [] };
  }
  const signingKeys = findAuthenticodeSigningKeysDeep(parsed);
  if (signingKeys.length > 0) {
    return { ok: false, reason: 'tauri-authenticode-signing-configured', signingKeys };
  }
  return { ok: true, signingKeys: [] };
}

/** Returns Authenticode signing key names mentioned in a CLI config argument or file text. */
export function findAuthenticodeSigningKeysInConfigText(source) {
  const text = String(source ?? '');
  return TAURI_AUTHENTICODE_SIGNING_KEYS.filter((key) => text.includes(key));
}

/** Returns Authenticode signing key names appearing anywhere as keys in a parsed config value. */
export function findAuthenticodeSigningKeysDeep(tauriConfig) {
  const found = new Set();
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (TAURI_AUTHENTICODE_SIGNING_KEYS.includes(key)) found.add(key);
      visit(value);
    }
  };
  visit(tauriConfig);
  return TAURI_AUTHENTICODE_SIGNING_KEYS.filter((key) => found.has(key));
}

/** Exact Tauri resource map: source path -> bundle destination path. */
export const EXPECTED_TAURI_RESOURCES = {
  '../dist/': 'server/dist/',
  '../public/': 'server/public/',
  '../THIRD_PARTY_NOTICES.txt': 'THIRD_PARTY_NOTICES.txt',
  '../package.json': 'server/package.json',
  '../bot-system/templates/rules/': 'server/bot-system/templates/rules/',
  '../oabc-swap-helper-pin.json': 'server/oabc-swap-helper-pin.json',
};

function unsafeResourcePath(value, allowLeadingParent) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return true;
  // Absolute drive paths, rooted paths and UNC paths are never bundle inputs.
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value)) return true;
  const segments = value.split(/[\\/]+/);
  let sawParent = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === '..') {
      if (!allowLeadingParent || sawParent || index !== 0) return true;
      sawParent = true;
    } else if (segment === '.') {
      return true;
    }
  }
  return false;
}

/**
 * Validates an exact Tauri resource map. Returns a stable reason code without
 * echoing a full path; callers may include the offending resource key.
 */
export function validateTauriResources(resources) {
  if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) {
    return { ok: false, reason: 'tauri-resource-shape' };
  }
  const entries = Object.entries(resources);
  const expected = Object.entries(EXPECTED_TAURI_RESOURCES);
  if (entries.length !== expected.length) {
    return { ok: false, reason: 'tauri-resource-count' };
  }
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || typeof value !== 'string') {
      return { ok: false, reason: 'tauri-resource-shape' };
    }
    if (!Object.prototype.hasOwnProperty.call(EXPECTED_TAURI_RESOURCES, key)) {
      return { ok: false, reason: 'tauri-resource-unapproved', detail: key };
    }
    if (EXPECTED_TAURI_RESOURCES[key] !== value) {
      return { ok: false, reason: 'tauri-resource-target', detail: key };
    }
    if (unsafeResourcePath(key, true) || unsafeResourcePath(value, false)) {
      return { ok: false, reason: 'tauri-resource-unsafe', detail: key };
    }
  }
  return { ok: true };
}

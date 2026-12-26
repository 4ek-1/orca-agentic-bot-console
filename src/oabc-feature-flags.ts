// OABC P1 feature flags for new actions.
//
// Every new OABC action is OFF by default. The catalog is closed: unknown flag
// IDs are rejected at construction and read as disabled at runtime. Enabling a
// write action requires an explicit override supplied by the future owner-PC
// settings/bridge layer; this module has no filesystem or environment input.
//
// Nothing here is wired into routes, the broker or the UI yet.

export interface OabcFeatureFlagDefinition {
  /** Always false. Kept explicit so reviewers can see the security default. */
  readonly defaultValue: false;
  /** Whether turning the flag on enables an action with local side effects. */
  readonly write: boolean;
  readonly description: string;
}

export const OABC_FEATURE_FLAGS = Object.freeze({
  brokerInvoke: Object.freeze({
    defaultValue: false,
    write: false,
    description: 'Allow the OABC tool broker to authorize any registered operation.',
  }),
  backupRun: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow a manual backup run through the broker.',
  }),
  backupRestore: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow restore from a verified backup.',
  }),
  backupPurge: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow purge of eligible backups.',
  }),
  schedulerBackup: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow the backup scheduler to start runs.',
  }),
  gitManagedCleanup: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow managed git cleanup through the structured git guard.',
  }),
  profileActivate: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow activating/changing the active profile.',
  }),
  quotaPolicyWrite: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow writing quota-policy.json through the owner-PC writer.',
  }),
  rulesApply: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow applying rule/template changes to bot homes.',
  }),
  projectScaffold: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow creating a project scaffold.',
  }),
  updateInstall: Object.freeze({
    defaultValue: false,
    write: true,
    description: 'Allow native update install/rollback actions.',
  }),
} as const satisfies Record<string, OabcFeatureFlagDefinition>);

export type OabcFeatureFlagId = keyof typeof OABC_FEATURE_FLAGS;

export interface OabcFeatureFlagSnapshot {
  readonly id: OabcFeatureFlagId;
  readonly enabled: boolean;
  readonly write: boolean;
  readonly definitionDefault: false;
  readonly overridden: boolean;
}

export class FeatureFlagError extends Error {
  readonly code: 'INVALID_INPUT' | 'UNKNOWN_FLAG' | 'FEATURE_DISABLED';

  constructor(code: FeatureFlagError['code'], message: string) {
    super(message);
    this.name = 'FeatureFlagError';
    this.code = code;
  }
}

const FLAG_IDS = Object.freeze(Object.keys(OABC_FEATURE_FLAGS) as OabcFeatureFlagId[]);

export function isOabcFeatureFlagId(value: unknown): value is OabcFeatureFlagId {
  return typeof value === 'string' && (FLAG_IDS as readonly string[]).includes(value);
}

export const WRITE_CAPABLE_FLAG_IDS: readonly OabcFeatureFlagId[] = Object.freeze(
  FLAG_IDS.filter((id) => OABC_FEATURE_FLAGS[id].write),
);

/** Creates a flag set. All flags start OFF; overrides must be explicit booleans. */
export function createFeatureFlags(overrides: Readonly<Record<string, boolean>> = {}): FeatureFlags {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new FeatureFlagError('INVALID_INPUT', 'feature flag overrides must be an object');
  }
  const enabled = new Set<OabcFeatureFlagId>();
  for (const [id, value] of Object.entries(overrides)) {
    if (!isOabcFeatureFlagId(id)) throw new FeatureFlagError('UNKNOWN_FLAG', 'unknown feature flag');
    if (typeof value !== 'boolean') throw new FeatureFlagError('INVALID_INPUT', 'feature flag values must be booleans');
    if (value) enabled.add(id);
  }
  return new FeatureFlags(enabled);
}

/** The default flag set: every OABC action is OFF. */
export function defaultFeatureFlags(): FeatureFlags {
  return createFeatureFlags();
}

export class FeatureFlags {
  private readonly enabled: ReadonlySet<OabcFeatureFlagId>;

  constructor(enabled: ReadonlySet<OabcFeatureFlagId>) {
    this.enabled = new Set(enabled);
    Object.freeze(this);
  }

  /** Unknown flag IDs read as disabled (deny by default). */
  isEnabled(id: unknown): boolean {
    return isOabcFeatureFlagId(id) && this.enabled.has(id);
  }

  /** Throws a stable error when the flag is unknown or OFF. */
  assertEnabled(id: unknown): void {
    if (!isOabcFeatureFlagId(id)) throw new FeatureFlagError('UNKNOWN_FLAG', 'unknown feature flag');
    if (!this.enabled.has(id)) throw new FeatureFlagError('FEATURE_DISABLED', 'feature flag is off');
  }

  list(): readonly OabcFeatureFlagSnapshot[] {
    return Object.freeze(
      FLAG_IDS.map((id) => Object.freeze({
        id,
        enabled: this.enabled.has(id),
        write: OABC_FEATURE_FLAGS[id].write,
        definitionDefault: false as const,
        overridden: this.enabled.has(id),
      })),
    );
  }

  /** Snapshot of enabled write actions; empty for the default set. */
  enabledWriteFlags(): readonly OabcFeatureFlagId[] {
    return Object.freeze(WRITE_CAPABLE_FLAG_IDS.filter((id) => this.enabled.has(id)));
  }
}

export function listOabcFeatureFlags(): readonly OabcFeatureFlagSnapshot[] {
  return Object.freeze(
    FLAG_IDS.map((id) => Object.freeze({
      id,
      enabled: false,
      write: OABC_FEATURE_FLAGS[id].write,
      definitionDefault: false as const,
      overridden: false,
    })),
  );
}

let runtimeOabcFeatureFlags: FeatureFlags = defaultFeatureFlags();

/** Current in-process flag set for OABC routes. Starts with every flag OFF. */
export function getOabcFeatureFlags(): FeatureFlags {
  return runtimeOabcFeatureFlags;
}

/** Future owner-PC settings bridge replaces the set; omitted/unknown values stay OFF. */
export function setOabcFeatureFlags(overrides: Readonly<Record<string, boolean>> = {}): FeatureFlags {
  runtimeOabcFeatureFlags = createFeatureFlags(overrides);
  return runtimeOabcFeatureFlags;
}

/** Rules write preview/confirm need rulesApply; restore write needs backupRestore. */
export function isOabcWriteKindEnabled(kind: unknown, flags: Pick<FeatureFlags, 'isEnabled'>): boolean {
  if (kind === 'rules') return flags.isEnabled('rulesApply');
  if (kind === 'restore') return flags.isEnabled('backupRestore');
  return false;
}

/** Secret-approval route is on when any of rulesApply, backupRestore or backupRun is on. */
export function isOabcSecretApprovalEnabled(flags: Pick<FeatureFlags, 'isEnabled'>): boolean {
  return flags.isEnabled('rulesApply') || flags.isEnabled('backupRestore') || flags.isEnabled('backupRun');
}

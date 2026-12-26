// OABC P1 typed operation/tool registration with default-deny behavior.
//
// The registry is the broker-facing catalog: callers pass an operation ID plus
// typed arguments, never a shell command, a script or a raw filesystem path.
// Registration is closed (no unknown definition fields, no functions, no path
// or command argument names) and invocation is denied unless *all* of these
// hold:
//   - the operation ID is registered
//   - `brokerInvoke` and every operation-specific feature flag are ON
//   - the transport is declared by the operation
//   - write-like operations are owner-PC only and explicitly confirmed
//   - arguments are exactly the declared keys and pass their typed schema
//
// Every new operation is registered with flags that default OFF, so the default
// registry authorizes nothing. Nothing here is wired into routes, the broker or
// the UI yet.

import {
  FeatureFlagError,
  FeatureFlags,
  isOabcFeatureFlagId,
  type OabcFeatureFlagId,
} from './oabc-feature-flags';

export type OabcOperationKind = 'read' | 'write' | 'native' | 'scheduler';
export type OabcOperationTransport = 'http' | 'ipc' | 'broker' | 'scheduler';
export type OabcOperationConfirmation = 'none' | 'preview' | 'reauth';

export type OabcOperationArgumentSpec =
  | { readonly type: 'id'; readonly maxLength?: number; readonly pattern?: 'sha256-hex' }
  | { readonly type: 'string'; readonly maxLength?: number }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'integer'; readonly min: number; readonly max: number }
  | { readonly type: 'boolean' }
  | { readonly type: 'idArray'; readonly maxItems?: number };

export interface OabcOperationDefinition {
  readonly id: string;
  readonly kind: OabcOperationKind;
  readonly transports: readonly OabcOperationTransport[];
  readonly summary: string;
  readonly args: Readonly<Record<string, OabcOperationArgumentSpec>>;
  readonly requiredFlags: readonly OabcFeatureFlagId[];
  readonly ownerPcOnly: boolean;
  readonly confirmation: OabcOperationConfirmation;
}

export interface OperationContext {
  readonly flags: FeatureFlags;
  readonly ownerPc: boolean;
  readonly transport: OabcOperationTransport;
  /** Owner confirmed the operation's preview/re-auth prompt. */
  readonly confirm?: boolean;
}

export type OperationDenialCode =
  | 'unknown-operation'
  | 'unknown-transport'
  | 'transport-not-allowed'
  | 'broker-disabled'
  | 'flag-disabled'
  | 'owner-pc-required'
  | 'confirmation-required'
  | 'forbidden-argument'
  | 'unexpected-argument'
  | 'missing-argument'
  | 'invalid-argument';

export interface OperationDenied {
  ok: false;
  code: OperationDenialCode;
  message: string;
  /** Flag ID when the denial is caused by a disabled flag. */
  flag?: OabcFeatureFlagId;
}

export interface OperationAllowed {
  ok: true;
  code: 'ALLOWED';
  operation: OabcOperationDefinition;
  normalizedArgs: Readonly<Record<string, string | number | boolean | readonly string[]>>;
}

export type OperationDecision = OperationAllowed | OperationDenied;

export type OperationRegistryErrorCode =
  | 'INVALID_OPERATION'
  | 'INVALID_ARGUMENT_SPEC'
  | 'FORBIDDEN_ARGUMENT_NAME'
  | 'DUPLICATE_OPERATION'
  | 'UNKNOWN_FLAG';

export class OperationRegistryError extends Error {
  readonly code: OperationRegistryErrorCode;

  constructor(code: OperationRegistryErrorCode, message: string) {
    super(message);
    this.name = 'OperationRegistryError';
    this.code = code;
  }
}

export class OperationDeniedError extends Error {
  readonly code: OperationDenialCode;
  readonly flag?: OabcFeatureFlagId;

  constructor(denial: OperationDenied) {
    super(denial.message);
    this.name = 'OperationDeniedError';
    this.code = denial.code;
    this.flag = denial.flag;
  }
}

const OPERATION_KINDS: readonly OabcOperationKind[] = ['read', 'write', 'native', 'scheduler'];
const TRANSPORTS: readonly OabcOperationTransport[] = ['http', 'ipc', 'broker', 'scheduler'];
const CONFIRMATIONS: readonly OabcOperationConfirmation[] = ['none', 'preview', 'reauth'];

const OPERATION_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*){1,3}$/;
const ARGUMENT_NAME_PATTERN = /^[a-z][a-zA-Z0-9]{0,39}$/;
const ID_VALUE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_ARGUMENT_NAME = /(path|paths|root|roots|cwd|dir|dirs|directory|file|files|filename|shell|command|commands|argv|exec|env|environment|script|url|uri)$/i;
const FORBIDDEN_ARGUMENT_PREFIX = /^(path|file|dir|cwd|root|shell|cmd|command|argv|exec|env|script|url|uri)/i;
const FORBIDDEN_ARGUMENT_NAMES = new Set(['args', 'raw', 'handler', 'callback', 'spawn', 'process']);

const DEFINITION_KEYS = new Set([
  'id',
  'kind',
  'transports',
  'summary',
  'args',
  'requiredFlags',
  'ownerPcOnly',
  'confirmation',
]);

export function isWriteLikeOperation(kind: OabcOperationKind): boolean {
  return kind !== 'read';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  return value;
}

function isForbiddenArgumentName(name: string): boolean {
  return FORBIDDEN_ARGUMENT_NAMES.has(name) || FORBIDDEN_ARGUMENT_NAME.test(name) || FORBIDDEN_ARGUMENT_PREFIX.test(name);
}

function validateArgumentSpec(name: string, spec: unknown): OabcOperationArgumentSpec {
  if (!ARGUMENT_NAME_PATTERN.test(name)) {
    throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'argument name is invalid');
  }
  if (isForbiddenArgumentName(name)) {
    throw new OperationRegistryError('FORBIDDEN_ARGUMENT_NAME', 'raw path/shell argument names are not allowed');
  }
  if (!isPlainObject(spec) || typeof spec.type !== 'string') {
    throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'argument spec is invalid');
  }
  const allowedKeys: Record<string, readonly string[]> = {
    id: ['type', 'maxLength', 'pattern'],
    string: ['type', 'maxLength'],
    enum: ['type', 'values'],
    integer: ['type', 'min', 'max'],
    boolean: ['type'],
    idArray: ['type', 'maxItems'],
  };
  const permitted = allowedKeys[spec.type];
  if (!permitted) throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'unknown argument type');
  for (const key of Object.keys(spec)) {
    if (!permitted.includes(key)) throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'unknown argument spec field');
  }

  if (spec.type === 'id' || spec.type === 'string') {
    const maxLength = spec.maxLength ?? (spec.type === 'id' ? 128 : 200);
    if (!Number.isSafeInteger(maxLength) || (maxLength as number) < 1 || (maxLength as number) > 1024) {
      throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'argument maxLength is invalid');
    }
    if (spec.type === 'id') {
      if (spec.pattern !== undefined && spec.pattern !== 'sha256-hex') {
        throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'argument pattern is invalid');
      }
      if (spec.pattern === 'sha256-hex' && maxLength !== 64) {
        throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'sha256-hex id arguments must be exactly 64 chars');
      }
      return Object.freeze({
        type: 'id', maxLength,
        ...(spec.pattern === 'sha256-hex' ? { pattern: 'sha256-hex' as const } : {}),
      }) as OabcOperationArgumentSpec;
    }
    return Object.freeze({ type: spec.type, maxLength }) as OabcOperationArgumentSpec;
  }
  if (spec.type === 'enum') {
    if (!Array.isArray(spec.values) || spec.values.length === 0 || spec.values.length > 64) {
      throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'enum values are invalid');
    }
    const values: string[] = [];
    for (const value of spec.values) {
      if (typeof value !== 'string' || !value || value.length > 64 || CONTROL_CHAR_PATTERN.test(value)) {
        throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'enum value is invalid');
      }
      if (values.includes(value)) throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'duplicate enum value');
      values.push(value);
    }
    return Object.freeze({ type: 'enum', values: Object.freeze(values) });
  }
  if (spec.type === 'integer') {
    if (!Number.isSafeInteger(spec.min) || !Number.isSafeInteger(spec.max) || (spec.min as number) > (spec.max as number)) {
      throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'integer bounds are invalid');
    }
    return Object.freeze({ type: 'integer', min: spec.min as number, max: spec.max as number });
  }
  if (spec.type === 'boolean') return Object.freeze({ type: 'boolean' });
  const maxItems = spec.maxItems ?? 32;
  if (!Number.isSafeInteger(maxItems) || (maxItems as number) < 1 || (maxItems as number) > 64) {
    throw new OperationRegistryError('INVALID_ARGUMENT_SPEC', 'idArray maxItems is invalid');
  }
  return Object.freeze({ type: 'idArray', maxItems: maxItems as number });
}

function validateDefinition(raw: unknown): OabcOperationDefinition {
  if (!isPlainObject(raw)) throw new OperationRegistryError('INVALID_OPERATION', 'operation definition must be an object');
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) {
      throw new OperationRegistryError('INVALID_OPERATION', 'unknown operation definition field');
    }
  }
  const { id, kind, transports, summary, args, requiredFlags, ownerPcOnly, confirmation } = raw;
  if (typeof id !== 'string' || !OPERATION_ID_PATTERN.test(id)) {
    throw new OperationRegistryError('INVALID_OPERATION', 'operation ID is invalid');
  }
  if (typeof kind !== 'string' || !(OPERATION_KINDS as readonly string[]).includes(kind)) {
    throw new OperationRegistryError('INVALID_OPERATION', 'operation kind is invalid');
  }
  if (!Array.isArray(transports) || transports.length === 0 || transports.length > 4) {
    throw new OperationRegistryError('INVALID_OPERATION', 'operation transports are invalid');
  }
  const transportSet = new Set<OabcOperationTransport>();
  for (const transport of transports) {
    if (typeof transport !== 'string' || !(TRANSPORTS as readonly string[]).includes(transport)) {
      throw new OperationRegistryError('INVALID_OPERATION', 'unknown operation transport');
    }
    if (transportSet.has(transport as OabcOperationTransport)) {
      throw new OperationRegistryError('INVALID_OPERATION', 'duplicate operation transport');
    }
    transportSet.add(transport as OabcOperationTransport);
  }
  if (typeof summary !== 'string' || !summary.trim() || summary.length > 500 || CONTROL_CHAR_PATTERN.test(summary)) {
    throw new OperationRegistryError('INVALID_OPERATION', 'operation summary is invalid');
  }
  if (typeof confirmation !== 'string' || !(CONFIRMATIONS as readonly string[]).includes(confirmation)) {
    throw new OperationRegistryError('INVALID_OPERATION', 'operation confirmation is invalid');
  }
  if (typeof ownerPcOnly !== 'boolean') {
    throw new OperationRegistryError('INVALID_OPERATION', 'ownerPcOnly must be a boolean');
  }
  if (transportSet.has('scheduler') && kind !== 'scheduler' && kind !== 'native') {
    throw new OperationRegistryError('INVALID_OPERATION', 'scheduler transport is only valid for native/scheduler operations');
  }
  if (kind === 'scheduler' && (!transportSet.has('scheduler') || transportSet.size !== 1)) {
    throw new OperationRegistryError('INVALID_OPERATION', 'scheduler operations use only the scheduler transport');
  }
  const writeLike = isWriteLikeOperation(kind as OabcOperationKind);
  if (writeLike && !ownerPcOnly) {
    throw new OperationRegistryError('INVALID_OPERATION', 'write-like operations must be owner-PC only');
  }
  if (writeLike && confirmation === 'none') {
    throw new OperationRegistryError('INVALID_OPERATION', 'write-like operations need preview or re-auth confirmation');
  }
  if (!writeLike && confirmation !== 'none') {
    throw new OperationRegistryError('INVALID_OPERATION', 'read operations cannot require confirmation');
  }

  if (!isPlainObject(args)) throw new OperationRegistryError('INVALID_OPERATION', 'operation args must be an object');
  const argNames = Object.keys(args);
  if (argNames.length > 16) throw new OperationRegistryError('INVALID_OPERATION', 'too many operation arguments');
  const normalizedArgs: Record<string, OabcOperationArgumentSpec> = {};
  for (const name of argNames) {
    normalizedArgs[name] = validateArgumentSpec(name, args[name]);
  }

  if (!Array.isArray(requiredFlags) || requiredFlags.length === 0 || requiredFlags.length > 8) {
    throw new OperationRegistryError('INVALID_OPERATION', 'requiredFlags must list at least one known flag');
  }
  const flags: OabcFeatureFlagId[] = [];
  for (const flag of requiredFlags) {
    if (!isOabcFeatureFlagId(flag)) throw new OperationRegistryError('UNKNOWN_FLAG', 'unknown feature flag');
    if (flags.includes(flag)) throw new OperationRegistryError('INVALID_OPERATION', 'duplicate feature flag');
    flags.push(flag);
  }
  // brokerInvoke is mandatory for every operation, even reads.
  if (!flags.includes('brokerInvoke')) {
    throw new OperationRegistryError('INVALID_OPERATION', 'operations must require brokerInvoke');
  }
  if (!writeLike && flags.length !== 1) {
    throw new OperationRegistryError('INVALID_OPERATION', 'read operations may only require brokerInvoke');
  }

  return deepFreeze({
    id,
    kind: kind as OabcOperationKind,
    transports: [...transportSet] as OabcOperationTransport[],
    summary,
    args: normalizedArgs,
    requiredFlags: flags,
    ownerPcOnly,
    confirmation: confirmation as OabcOperationConfirmation,
  });
}

function deny(code: OperationDenialCode, message: string, flag?: OabcFeatureFlagId): OperationDenied {
  return flag ? { ok: false, code, message, flag } : { ok: false, code, message };
}

function isValidIdValue(value: unknown, maxLength = 128): value is string {
  return typeof value === 'string' && value.length <= maxLength && ID_VALUE_PATTERN.test(value) && !value.includes('..');
}

function validateArgumentValue(name: string, spec: OabcOperationArgumentSpec, value: unknown): OperationDenied | { ok: true; value: string | number | boolean | readonly string[] } {
  switch (spec.type) {
    case 'id':
      if (!isValidIdValue(value, spec.maxLength)) return deny('invalid-argument', `argument ${name} is not a valid ID`);
      if (spec.pattern === 'sha256-hex' && (value.length !== 64 || !/^[0-9a-f]{64}$/.test(value))) {
        return deny('invalid-argument', `argument ${name} must be a 64-character lowercase hex digest`);
      }
      return { ok: true, value };
    case 'string': {
      if (typeof value !== 'string' || !value || value !== value.trim() || value.length > (spec.maxLength ?? 200)) {
        return deny('invalid-argument', `argument ${name} is not a valid string`);
      }
      if (CONTROL_CHAR_PATTERN.test(value) || value.includes('/') || value.includes('\\') || value.includes('..')) {
        return deny('invalid-argument', `argument ${name} must not contain path-like text`);
      }
      return { ok: true, value };
    }
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) {
        return deny('invalid-argument', `argument ${name} is not an allowed value`);
      }
      return { ok: true, value };
    case 'integer':
      if (!Number.isSafeInteger(value) || (value as number) < spec.min || (value as number) > spec.max) {
        return deny('invalid-argument', `argument ${name} is out of range`);
      }
      return { ok: true, value: value as number };
    case 'boolean':
      if (typeof value !== 'boolean') return deny('invalid-argument', `argument ${name} must be a boolean`);
      return { ok: true, value };
    case 'idArray': {
      if (!Array.isArray(value) || value.length === 0 || value.length > (spec.maxItems ?? 32)) {
        return deny('invalid-argument', `argument ${name} is not a valid ID list`);
      }
      const seen = new Set<string>();
      for (const entry of value) {
        if (!isValidIdValue(entry)) return deny('invalid-argument', `argument ${name} contains an invalid ID`);
        if (seen.has(entry)) return deny('invalid-argument', `argument ${name} contains a duplicate ID`);
        seen.add(entry);
      }
      return { ok: true, value: Object.freeze([...value] as string[]) };
    }
    default:
      return deny('invalid-argument', `argument ${name} has an unsupported type`);
  }
}

export class OperationRegistry {
  private readonly operations = new Map<string, OabcOperationDefinition>();

  register(definition: unknown): OabcOperationDefinition {
    const normalized = validateDefinition(definition);
    if (this.operations.has(normalized.id)) {
      throw new OperationRegistryError('DUPLICATE_OPERATION', 'operation is already registered');
    }
    this.operations.set(normalized.id, normalized);
    return normalized;
  }

  has(id: unknown): boolean {
    return typeof id === 'string' && this.operations.has(id);
  }

  get(id: unknown): OabcOperationDefinition | null {
    return typeof id === 'string' ? this.operations.get(id) ?? null : null;
  }

  list(): readonly OabcOperationDefinition[] {
    return Object.freeze([...this.operations.values()]);
  }

  /**
   * Authorizes an invocation. Denials are stable and carry no argument values.
   * Callers must treat any non-`ok` result as a hard stop.
   */
  decide(request: unknown, context: OperationContext): OperationDecision {
    if (!isPlainObject(request) || typeof request.id !== 'string') {
      return deny('unknown-operation', 'operation ID is required');
    }
    for (const key of Object.keys(request)) {
      if (key === 'id' || key === 'args') continue;
      if (isForbiddenArgumentName(key)) return deny('forbidden-argument', 'raw path or shell arguments are not allowed');
      return deny('unexpected-argument', 'unexpected request field');
    }
    const operation = this.operations.get(request.id);
    if (!operation) return deny('unknown-operation', 'unknown operation');
    if (!context || !(TRANSPORTS as readonly string[]).includes(context.transport)) {
      return deny('unknown-transport', 'unknown transport');
    }
    if (!(context.flags instanceof FeatureFlags) || typeof context.flags.assertEnabled !== 'function') {
      return deny('broker-disabled', 'tool broker flags are unavailable', 'brokerInvoke');
    }
    if (!operation.transports.includes(context.transport)) {
      return deny('transport-not-allowed', 'transport is not allowed for this operation');
    }

    let brokerEnabled = false;
    try {
      context.flags.assertEnabled('brokerInvoke');
      brokerEnabled = true;
    } catch (error) {
      if (!(error instanceof FeatureFlagError)) throw error;
    }
    if (!brokerEnabled) return deny('broker-disabled', 'tool broker is disabled', 'brokerInvoke');
    for (const flag of operation.requiredFlags) {
      if (flag === 'brokerInvoke') continue;
      if (!context.flags.isEnabled(flag)) return deny('flag-disabled', 'feature flag is off', flag);
    }

    if (operation.ownerPcOnly && context.ownerPc !== true) {
      return deny('owner-pc-required', 'operation requires the owner PC');
    }
    if (operation.confirmation !== 'none' && context.confirm !== true) {
      return deny('confirmation-required', 'operation requires explicit confirmation');
    }

    const args = request.args;
    if (!isPlainObject(args)) return deny('invalid-argument', 'arguments must be an object');

    for (const key of Object.keys(args)) {
      if (isForbiddenArgumentName(key) || FORBIDDEN_ARGUMENT_NAMES.has(key)) {
        return deny('forbidden-argument', 'raw path or shell arguments are not allowed');
      }
    }
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(operation.args, key)) {
        return deny('unexpected-argument', 'unexpected argument');
      }
    }
    for (const key of Object.keys(operation.args)) {
      if (!Object.prototype.hasOwnProperty.call(args, key)) {
        return deny('missing-argument', 'missing required argument');
      }
    }

    const normalizedArgs: Record<string, string | number | boolean | readonly string[]> = {};
    for (const [name, spec] of Object.entries(operation.args)) {
      const result = validateArgumentValue(name, spec, args[name]);
      if (result.ok !== true) return result;
      normalizedArgs[name] = result.value;
    }

    return { ok: true, code: 'ALLOWED', operation, normalizedArgs: deepFreeze(normalizedArgs) };
  }

  /** Throws `OperationDeniedError` unless the invocation is authorized. */
  assertAllowed(request: unknown, context: OperationContext): OperationAllowed {
    const decision = this.decide(request, context);
    if (!decision.ok) throw new OperationDeniedError(decision);
    return decision;
  }
}

/**
 * Proposed OABC operations, all OFF by default. Registration only: none of
 * these is reachable from an HTTP route, IPC command or the broker yet.
 */
export const OABC_PROPOSED_OPERATIONS: readonly OabcOperationDefinition[] = deepFreeze([
  {
    id: 'profile.read',
    kind: 'read',
    transports: ['http', 'ipc'],
    summary: 'Read a profile by opaque ID.',
    args: { profileId: { type: 'id' } },
    requiredFlags: ['brokerInvoke'],
    ownerPcOnly: false,
    confirmation: 'none',
  },
  {
    id: 'profile.activate',
    kind: 'write',
    transports: ['http', 'ipc'],
    summary: 'Activate a profile after owner confirmation.',
    args: { profileId: { type: 'id' }, expectedRevision: { type: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER } },
    requiredFlags: ['brokerInvoke', 'profileActivate'],
    ownerPcOnly: true,
    confirmation: 'preview',
  },
  {
    id: 'quota.write',
    kind: 'write',
    transports: ['http'],
    summary: 'Write quota policy through the owner-PC writer after confirming the relation revision.',
    args: {
      operation: { type: 'enum', values: ['edit', 'import', 'revert', 'default', 'migration'] },
      expectedRevision: { type: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
      expectedRelationRevision: { type: 'id', maxLength: 64, pattern: 'sha256-hex' },
    },
    requiredFlags: ['brokerInvoke', 'quotaPolicyWrite'],
    ownerPcOnly: true,
    confirmation: 'reauth',
  },
  {
    id: 'backup.run',
    kind: 'native',
    transports: ['ipc', 'scheduler'],
    summary: 'Run a backup into the configured backup root.',
    args: { category: { type: 'enum', values: ['daily-bots', 'pre-change', 'update'] } },
    requiredFlags: ['brokerInvoke', 'backupRun'],
    ownerPcOnly: true,
    confirmation: 'preview',
  },
  {
    id: 'backup.restore',
    kind: 'native',
    transports: ['ipc'],
    summary: 'Restore a verified backup after re-authentication.',
    args: { backupId: { type: 'id' } },
    requiredFlags: ['brokerInvoke', 'backupRestore'],
    ownerPcOnly: true,
    confirmation: 'reauth',
  },
  {
    id: 'git.cleanup',
    kind: 'write',
    transports: ['broker'],
    summary: 'Run allowlisted cleanup through the structured git guard.',
    args: { worktreeId: { type: 'id' } },
    requiredFlags: ['brokerInvoke', 'gitManagedCleanup'],
    ownerPcOnly: true,
    confirmation: 'preview',
  },
  {
    id: 'scheduler.backup',
    kind: 'scheduler',
    transports: ['scheduler'],
    summary: 'Start the scheduled backup cadence.',
    args: { cadence: { type: 'enum', values: ['daily', 'weekly'] } },
    requiredFlags: ['brokerInvoke', 'schedulerBackup'],
    ownerPcOnly: true,
    confirmation: 'preview',
  },
] as OabcOperationDefinition[]);

export function createDefaultOperationRegistry(): OperationRegistry {
  const registry = new OperationRegistry();
  for (const operation of OABC_PROPOSED_OPERATIONS) registry.register(operation);
  return registry;
}

import { FoundationError, identifier, invalid, record, revision } from './validation';

export type EnvironmentContext = Readonly<{
  mode: 'demo' | 'local-mock' | 'testnet';
  environmentId: string;
  schemaVersion: 1;
}>;

export type ScenarioScope = Readonly<Omit<EnvironmentContext, 'mode'> & {
  mode: 'local-mock';
  scenarioId: string;
  scenarioRevision: number;
}>;

export type LocalContext = Readonly<ScenarioScope & { clockRevision: number }>;
const environmentFields = ['mode', 'environmentId', 'schemaVersion'] as const;
const scopeFields = [...environmentFields, 'scenarioId', 'scenarioRevision'] as const;

function readEnvironment(data: Record<string, unknown>): EnvironmentContext {
  if (data.schemaVersion !== 1) throw new FoundationError('UNSUPPORTED_SCHEMA', 'Unsupported context schema.');
  if (data.mode !== 'demo' && data.mode !== 'local-mock' && data.mode !== 'testnet') return invalid('mode');
  return Object.freeze({
    mode: data.mode, environmentId: identifier(data.environmentId, 'environmentId'), schemaVersion: 1,
  });
}

/** Validation only. Parsing a context does not authorize its mode or prove a session. */
export function parseEnvironmentContext(value: unknown): EnvironmentContext {
  return readEnvironment(record(value, environmentFields, 'environment context'));
}

function readScope(data: Record<string, unknown>): ScenarioScope {
  const environment = readEnvironment(data);
  if (environment.mode !== 'local-mock') return invalid('local mode');
  return Object.freeze({
    ...environment, mode: 'local-mock',
    scenarioId: identifier(data.scenarioId, 'scenarioId'),
    scenarioRevision: revision(data.scenarioRevision, 'scenarioRevision'),
  });
}

export function parseScenarioScope(value: unknown): ScenarioScope {
  return readScope(record(value, scopeFields, 'scenario scope'));
}

export function parseLocalContext(value: unknown): LocalContext {
  const data = record(value, [...scopeFields, 'clockRevision'], 'local context');
  return Object.freeze({ ...readScope(data), clockRevision: revision(data.clockRevision, 'clockRevision') });
}

export function scenarioScope(value: LocalContext): ScenarioScope {
  const parsed = parseLocalContext(value);
  return readScope(parsed);
}

/** Stable across clock advances, different after a reset/restore revision. Not an ACL. */
export function scenarioKey(value: ScenarioScope): string {
  const scope = parseScenarioScope(value);
  return JSON.stringify([scope.mode, scope.schemaVersion, scope.environmentId, scope.scenarioId, scope.scenarioRevision]);
}

/** Caller must obtain current from trusted state, not from the same request as presented. */
export function assertCurrentContext(current: LocalContext, presented: unknown): void {
  const expected = parseLocalContext(current);
  const actual = parseLocalContext(presented);
  if (scenarioKey(scenarioScope(expected)) !== scenarioKey(scenarioScope(actual)) || expected.clockRevision !== actual.clockRevision) {
    throw new FoundationError('CONTEXT_MISMATCH', 'Context is stale or belongs to a different scenario.');
  }
}

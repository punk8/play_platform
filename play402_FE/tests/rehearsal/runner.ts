import { rehearsalCases } from './scenarios';

export type Facts = Readonly<Record<string, string | number | boolean>>;
export type RehearsalCase = Readonly<{ id: string; run(): Facts }>;
type CaseResult = Readonly<{ id: string; status: 'passed'; facts: Facts }> |
  Readonly<{ id: string; status: 'failed'; error: 'CHECK_FAILED' | 'EVIDENCE_INVALID' }>;

function evidence(value: unknown): Facts | null {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const entries = Object.getOwnPropertyDescriptors(value);
  if (!Object.keys(entries).length || Reflect.ownKeys(value).some((key) => typeof key !== 'string')) return null;
  const facts: Record<string, string | number | boolean> = {};
  for (const [key, descriptor] of Object.entries(entries)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || !('value' in descriptor)) return null;
    const item: unknown = descriptor.value;
    if (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ||
        typeof item === 'boolean' || typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item)) {
      Object.defineProperty(facts, key, { value: item, enumerable: true });
    } else return null;
  }
  return Object.freeze(facts);
}

/** Synchronous, trusted test cases only. No case discovery, files, clocks or network. */
export function runRehearsal(catalog: readonly RehearsalCase[] = rehearsalCases) {
  const ids = new Set<string>();
  if (!Array.isArray(catalog) || catalog.length === 0) throw new Error('Invalid rehearsal catalog.');
  // Validate the entire selection before executing any case; no empty-suite green result.
  const selected = Array.from(catalog, (item) => {
    if (!item || typeof item.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(item.id) ||
        ids.has(item.id) || typeof item.run !== 'function') throw new Error('Invalid rehearsal catalog.');
    ids.add(item.id);
    return { id: item.id, run: item.run };
  });
  const cases: CaseResult[] = selected.map(({ id, run }) => {
    try {
      const facts = evidence(run());
      return facts ? Object.freeze({ id, status: 'passed' as const, facts }) :
        Object.freeze({ id, status: 'failed' as const, error: 'EVIDENCE_INVALID' as const });
    } catch {
      // Never serialize thrown input, credentials, error text or a stack in the artifact.
      return Object.freeze({ id, status: 'failed' as const, error: 'CHECK_FAILED' as const });
    }
  });
  const failed = cases.filter((item) => item.status === 'failed').length;
  return Object.freeze({ schemaVersion: 1 as const, suite: 'local-marker-integration-v1',
    mode: 'local-mock' as const, executionKind: 'no-funds-test' as const,
    status: failed ? 'failed' as const : 'passed' as const, total: cases.length,
    passed: cases.length - failed, failed, cases: Object.freeze(cases) });
}

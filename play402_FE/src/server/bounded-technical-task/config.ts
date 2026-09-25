import { createHash } from 'node:crypto';
import { copyDiagnosticJson, DiagnosticCapacityError } from '../../adapters/index-source-diagnostics/values';
import { parseScenarioScope } from '../../modules/foundation/context';
import { identifier } from '../../modules/foundation/validation';
import { fail } from './errors';
import type { TechnicalTaskBinding, TechnicalTaskConfig, TechnicalTaskReceipt, TechnicalTaskRequest } from './types';

function copy<T>(input: unknown, maxBytes: number, maxNodes: number): T {
  try { return copyDiagnosticJson(input, { maxBytes, maxNodes, maxDepth: 8, maxRows: 1 }) as T; }
  catch (error) {
    // The shared copier replaces arbitrary reflection failures with safe, owned errors.
    return fail('rejected', error instanceof DiagnosticCapacityError ? 'capacity' : 'invalid-input');
  }
}
export const copyState = <T>(input: unknown, maxBytes: number): T => copy<T>(input, maxBytes, 128);
export const copyResult = <T>(input: unknown): T => copy<T>(input, 16384, 128);

/** Only call on already bounded, copied plain data. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' +
      canonical((value as Record<string, unknown>)[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function fields(input: unknown, names: readonly string[]) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return fail('rejected', 'invalid-input');
  const keys = Object.keys(input);
  if (keys.length !== names.length || keys.some(key => !names.includes(key))) return fail('rejected', 'invalid-input');
  return input as Record<string, unknown>;
}

function integer(value: unknown, minimum: number, maximum: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    return fail('rejected', 'invalid-input');
  }
  return value;
}

const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export function createTechnicalTaskBinding(input: unknown): TechnicalTaskBinding {
  try {
    const data = fields(copy(input, 16384, 256), ['realmId', 'scope', 'callerId', 'taskKind', 'fixture', 'limits']);
    const fixture = fields(data.fixture, ['fixtureId', 'content']);
    const limits = fields(data.limits, ['maxPortCalls', 'maxApplyCalls', 'maxElapsedMs', 'maxInputBytes', 'maxStateBytes']);
    const content = fixture.content;
    if (data.taskKind !== 'record-fixture-receipt-v1' || typeof content !== 'string' ||
        !/^[\x20-\x7e\n]{1,4096}$/.test(content) || limits.maxApplyCalls !== 1) throw new Error();
    const config = copy<TechnicalTaskConfig>({
      realmId: identifier(data.realmId, 'realmId'), scope: parseScenarioScope(data.scope),
      callerId: identifier(data.callerId, 'callerId'), taskKind: 'record-fixture-receipt-v1',
      fixture: { fixtureId: identifier(fixture.fixtureId, 'fixtureId'), content },
      limits: { maxPortCalls: integer(limits.maxPortCalls, 1, 4), maxApplyCalls: 1,
        maxElapsedMs: integer(limits.maxElapsedMs, 1, 60000),
        maxInputBytes: integer(limits.maxInputBytes, 1, 16384), maxStateBytes: integer(limits.maxStateBytes, 1, 65536) },
    }, 16384, 256);
    const fixtureDigest = hash(config.fixture.content);
    const intentDigest = hash('play402-technical-task-intent-v1:' + canonical({ realmId: config.realmId,
      scope: config.scope, taskKind: config.taskKind, fixtureId: config.fixture.fixtureId, fixtureDigest }));
    return Object.freeze({ config, digest: hash('play402-technical-task-config-v1:' + canonical(config)),
      workId: 'task-' + intentDigest, intentDigest, fixtureDigest });
  } catch { throw new Error('Invalid technical task configuration.'); }
}

export function matchingBinding(input: unknown, pinned: TechnicalTaskBinding): void {
  try {
    const data = fields(copy(input, 16384, 256), ['config', 'digest', 'workId', 'intentDigest', 'fixtureDigest']);
    const actual = createTechnicalTaskBinding(data.config);
    if (canonical(data) !== canonical(actual) || canonical(actual) !== canonical(pinned)) throw new Error();
  } catch { return fail('rejected', 'binding-mismatch'); }
}

export function expectedReceipt(binding: TechnicalTaskBinding): TechnicalTaskReceipt {
  return copyResult({ schemaVersion: 1, executionKind: 'simulated-task-receipt', workId: binding.workId,
    intentDigest: binding.intentDigest, fixtureId: binding.config.fixture.fixtureId,
    fixtureDigest: binding.fixtureDigest, effectSequence: 1 });
}

export function validateReceipt(input: unknown, binding: TechnicalTaskBinding): TechnicalTaskReceipt {
  const value = copyResult<TechnicalTaskReceipt>(input);
  if (canonical(value) !== canonical(expectedReceipt(binding))) return fail('rejected', 'invalid-input');
  return value;
}

export function parseInvocation(context: unknown, request: unknown, binding: TechnicalTaskBinding): TechnicalTaskRequest {
  const wrapper = fields(copy({ context, request }, binding.config.limits.maxInputBytes, 128), ['context', 'request']);
  const suppliedContext = fields(wrapper.context, ['kind', 'realmId', 'scope', 'callerId', 'capability']);
  const supplied = fields(wrapper.request, ['requestId', 'deliveryId', 'workId', 'budget']);
  const budget = fields(supplied.budget, ['maxPortCalls', 'maxApplyCalls', 'maxElapsedMs']);
  const requestId = identifier(supplied.requestId, 'requestId'), deliveryId = identifier(supplied.deliveryId, 'deliveryId');
  const parsedBudget = { maxPortCalls: integer(budget.maxPortCalls, 0, binding.config.limits.maxPortCalls),
    maxApplyCalls: integer(budget.maxApplyCalls, 0, binding.config.limits.maxApplyCalls),
    maxElapsedMs: integer(budget.maxElapsedMs, 1, binding.config.limits.maxElapsedMs) };
  const expectedContext = { kind: 'local-task-test-context', realmId: binding.config.realmId,
    scope: binding.config.scope, callerId: binding.config.callerId, capability: binding.config.taskKind };
  if (canonical(suppliedContext) !== canonical(expectedContext) || supplied.workId !== binding.workId) {
    return fail('rejected', 'binding-mismatch');
  }
  return copyResult({ requestId, deliveryId, workId: binding.workId, budget: parsedBudget });
}

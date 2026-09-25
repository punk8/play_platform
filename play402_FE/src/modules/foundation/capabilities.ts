import { parseEnvironmentContext, type EnvironmentContext } from './context';
import { boolean, identifier, identifiers, invalid, record, text } from './validation';

export type EvidenceStatus = 'documented-compatible' | 'documented-conflicting' | 'documented-incomplete' | 'not-found';
export type RuleEvidence = Readonly<{
  ruleId: string;
  evidenceStatus: EvidenceStatus;
  sources: readonly Readonly<{ documentId: string; locator: string }>[];
  localAdoption?: Readonly<{ reference: string }>;
}>;
export type CapabilityDefinition = Readonly<{
  capabilityId: string;
  displayImplemented: boolean;
  localExecutionImplemented: boolean;
  requiredRuleIds: readonly string[];
}>;
export type CapabilityBlocker = Readonly<{
  code: 'RULE_MISSING' | 'RULE_UNRESOLVED' | 'LOCAL_ADOPTION_MISSING' | 'IMPLEMENTATION_MISSING' | 'NOT_LOCAL_MOCK';
  ruleId?: string;
}>;
export type CapabilityStatus = Readonly<{
  capabilityId: string;
  designReady: boolean;
  displayImplemented: boolean;
  localExecutionImplemented: boolean;
  canDisplay: boolean;
  canExecuteLocally: boolean;
  blockers: readonly CapabilityBlocker[];
}>;

export function parseRuleEvidence(value: unknown): RuleEvidence {
  const data = record(value, ['ruleId', 'evidenceStatus', 'sources', 'localAdoption'], 'rule evidence');
  const status = data.evidenceStatus;
  if (status !== 'documented-compatible' && status !== 'documented-conflicting' &&
      status !== 'documented-incomplete' && status !== 'not-found') return invalid('evidence status');
  if (!Array.isArray(data.sources) || (status !== 'not-found' && data.sources.length === 0)) return invalid('rule sources');
  const sources = Object.freeze(Array.from(data.sources, (source) => {
    const parsed = record(source, ['documentId', 'locator'], 'rule source');
    return Object.freeze({ documentId: identifier(parsed.documentId, 'documentId'), locator: text(parsed.locator, 'locator') });
  }));
  const base: RuleEvidence = { ruleId: identifier(data.ruleId, 'ruleId'), evidenceStatus: status, sources };
  if (data.localAdoption === undefined) return Object.freeze(base);
  if (status !== 'documented-compatible') return invalid('unresolved rule adoption');
  const adoption = record(data.localAdoption, ['reference'], 'local adoption');
  return Object.freeze({ ...base, localAdoption: Object.freeze({ reference: text(adoption.reference, 'adoption reference') }) });
}

/**
 * Internal readiness calculation, NOT an authorization boundary.
 * Inputs must come from trusted server configuration/evidence. No current product
 * rule is auto-adopted here, and no HTTP endpoint or executable action is registered.
 */
export function evaluateCapability(
  environment: EnvironmentContext, definition: CapabilityDefinition, evidence: readonly RuleEvidence[],
): CapabilityStatus {
  const context = parseEnvironmentContext(environment);
  const data = record(definition, ['capabilityId', 'displayImplemented', 'localExecutionImplemented', 'requiredRuleIds'], 'capability definition');
  const capabilityId = identifier(data.capabilityId, 'capabilityId');
  const displayImplemented = boolean(data.displayImplemented, 'displayImplemented');
  const localExecutionImplemented = boolean(data.localExecutionImplemented, 'localExecutionImplemented');
  const requiredRuleIds = identifiers(data.requiredRuleIds, 'requiredRuleIds');
  if (!Array.isArray(evidence)) return invalid('rule evidence list');
  const rules = new Map<string, RuleEvidence>();
  for (const item of evidence) {
    const parsed = parseRuleEvidence(item);
    if (rules.has(parsed.ruleId)) return invalid('duplicate ruleId');
    rules.set(parsed.ruleId, parsed);
  }

  let designReady = true;
  const blockers: CapabilityBlocker[] = [];
  for (const ruleId of requiredRuleIds) {
    const rule = rules.get(ruleId);
    if (!rule) {
      designReady = false;
      blockers.push({ code: 'RULE_MISSING', ruleId });
    } else if (rule.evidenceStatus !== 'documented-compatible') {
      designReady = false;
      blockers.push({ code: 'RULE_UNRESOLVED', ruleId });
    } else if (!rule.localAdoption) {
      blockers.push({ code: 'LOCAL_ADOPTION_MISSING', ruleId });
    }
  }
  if (!localExecutionImplemented) blockers.push({ code: 'IMPLEMENTATION_MISSING' });
  if (context.mode !== 'local-mock') blockers.push({ code: 'NOT_LOCAL_MOCK' });
  return Object.freeze({
    capabilityId, designReady, displayImplemented, localExecutionImplemented,
    canDisplay: displayImplemented, canExecuteLocally: blockers.length === 0,
    blockers: Object.freeze(blockers.map((blocker) => Object.freeze(blocker))),
  });
}

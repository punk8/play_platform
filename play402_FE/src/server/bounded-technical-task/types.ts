import type { ScenarioScope } from '../../modules/foundation/context';

export type TechnicalTaskConfig = Readonly<{
  realmId: string; scope: ScenarioScope; callerId: string; taskKind: 'record-fixture-receipt-v1';
  fixture: Readonly<{ fixtureId: string; content: string }>;
  limits: Readonly<{ maxPortCalls: number; maxApplyCalls: 1; maxElapsedMs: number;
    maxInputBytes: number; maxStateBytes: number }>;
}>;
export type TechnicalTaskBinding = Readonly<{
  config: TechnicalTaskConfig; digest: string; workId: string; intentDigest: string; fixtureDigest: string;
}>;
export type TechnicalTaskReceipt = Readonly<{
  schemaVersion: 1; executionKind: 'simulated-task-receipt'; workId: string; intentDigest: string;
  fixtureId: string; fixtureDigest: string; effectSequence: 1;
}>;
export type TechnicalTaskCheckpointState = Readonly<{
  schemaVersion: 1; bindingDigest: string; workId: string; completion: TechnicalTaskReceipt | null;
}>;
export type TechnicalTaskEffectState = Readonly<{
  schemaVersion: 1; bindingDigest: string; workId: string; receipt: TechnicalTaskReceipt | null;
}>;
type PortBinding = Readonly<{ bindingDigest: string; workId: string }>;
export type CheckpointReadResult = PortBinding & (Readonly<{ status: 'empty' }> |
  Readonly<{ status: 'completed'; receipt: TechnicalTaskReceipt }>);
export type EffectObserveResult = PortBinding & (Readonly<{ status: 'absent'; observationRevision: 0 }> |
  Readonly<{ status: 'present'; observationRevision: 1; receipt: TechnicalTaskReceipt }>);
export type EffectEnsureResult = PortBinding & Readonly<{
  status: 'inserted' | 'already-present'; receipt: TechnicalTaskReceipt;
}>;
export type CheckpointRecordResult = PortBinding & Readonly<{
  status: 'recorded' | 'already-recorded'; receipt: TechnicalTaskReceipt;
}>;

/** Trusted asynchronous ports, not publicly supplied executable callbacks. */
export interface TechnicalTaskCheckpointPort {
  read(binding: TechnicalTaskBinding): Promise<unknown>;
  recordCompletion(binding: TechnicalTaskBinding, receipt: TechnicalTaskReceipt): Promise<unknown>;
}
export interface TechnicalTaskEffectPort {
  observe(binding: TechnicalTaskBinding): Promise<unknown>;
  ensureReceipt(binding: TechnicalTaskBinding): Promise<unknown>;
}
export type TechnicalTaskRequest = Readonly<{
  requestId: string; deliveryId: string; workId: string;
  budget: Readonly<{ maxPortCalls: number; maxApplyCalls: number; maxElapsedMs: number }>;
}>;
export type TechnicalTaskStatus = 'completed' | 'recoverable' | 'unknown' | 'needs-attention';
export type TechnicalTaskReason = 'receipt-and-checkpoint-confirmed' | 'work-not-started' |
  'checkpoint-pending' | 'budget-exhausted' | 'write-not-applied' | 'capacity' |
  'checkpoint-unavailable' | 'effect-unavailable' | 'effect-outcome-unknown' |
  'checkpoint-outcome-unknown' | 'invalid-input' | 'context-rejected' | 'binding-mismatch' |
  'invalid-port-evidence' | 'inconsistent-stores' | 'clock-invalid';
export type TechnicalTaskResult = Readonly<{
  schemaVersion: 1; executionKind: 'simulated-bounded-task';
  requestId: string | null; deliveryId: string | null; workId: string | null;
  status: TechnicalTaskStatus; reason: TechnicalTaskReason;
  progress: Readonly<{ confirmedEffect: 0 | 1 | null;
    checkpoint: 'unstarted' | 'completed' | 'unknown'; remainingEffects: 0 | 1 | null }>;
  usage: Readonly<{ portCalls: number; applyCalls: number; elapsedMs: number | null }>;
  receipt: TechnicalTaskReceipt | null;
}>;

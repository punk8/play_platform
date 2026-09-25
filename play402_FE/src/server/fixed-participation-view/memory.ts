import { randomBytes } from 'node:crypto';
import { createFixedViewBinding, digest, matchingBinding, safeId, type FixedViewBinding } from './config';
import { fail, failureInfo, failureResponse, response, safeStorageError } from './errors';
import { copyMemoryValue, nextSequence, validateState, type FixedViewState } from './state';

const operations = ['reserve', 'refresh', 'publish-check', 'publish', 'read-check', 'read-final',
  'observe', 'release', 'revoke', 'issue-test-grant'] as const;
export type FixedViewOperation = (typeof operations)[number];
export interface FixedViewStore {
  transact<T>(binding: FixedViewBinding, operation: FixedViewOperation, work: (state: FixedViewState) => T): Promise<T>;
}

export function credentialDigest(credential: unknown, binding: FixedViewBinding) {
  if (typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential)) return fail('unauthorized', 'authorization-required');
  return digest('fixed-participation-grant-v1:' + binding.digest + ':' + credential);
}

/** A synchronous atomic memory core, not cross-process persistence or public authentication. */
export class MemoryFixedViewStore implements FixedViewStore {
  readonly #binding: FixedViewBinding;
  #state: FixedViewState;
  #fault: { operation: FixedViewOperation; mode: 'before-commit' | 'after-commit' } | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(config: unknown) {
    this.#binding = createFixedViewBinding(config);
    try {
      this.#state = validateState({ schemaVersion: 1, realmId: this.#binding.config.realmId,
        bindingDigest: this.#binding.digest, sequence: 0, grants: [] }, this.#binding);
    } catch { throw new Error('Invalid fixed participation view configuration.'); }
  }

  snapshot() { return copyMemoryValue(this.#state, this.#binding.config.maxStateBytes); }

  failNext(operation: FixedViewOperation, mode: 'before-commit' | 'after-commit') {
    if (!operations.includes(operation) || operation === 'issue-test-grant' ||
        (mode !== 'before-commit' && mode !== 'after-commit')) throw new Error('Invalid fixed view fault configuration.');
    this.#fault = { operation, mode };
  }

  transact<T>(binding: FixedViewBinding, operation: FixedViewOperation, work: (state: FixedViewState) => T): Promise<T> {
    // Reentrant trusted calls queue behind the current transaction instead of overwriting its staged commit.
    const result = this.#tail.then(() => this.#commit(binding, operation, work));
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  #commit<T>(binding: FixedViewBinding, operation: FixedViewOperation, work: (state: FixedViewState) => T): T {
    try {
      matchingBinding(binding, this.#binding);
      if (!operations.includes(operation) || typeof work !== 'function') return fail('invalid', 'invalid-transaction');
      const staged = copyMemoryValue(this.#state, this.#binding.config.maxStateBytes, false);
      const returned = work(staged);
      if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')) {
        try {
          // This intrinsic does not read a result's arbitrary then property. Consume native rejection only.
          Promise.prototype.then.call(returned, undefined, () => undefined);
          return fail('invalid', 'asynchronous-transaction');
        } catch (error) { if (failureInfo(error)) throw error; }
      }
      // A promise or thenable is not ordinary data. Never await or execute its continuation.
      const result = copyMemoryValue(returned, this.#binding.config.maxStateBytes);
      const candidate = validateState(staged, this.#binding, this.#state.sequence);
      const changed = JSON.stringify(candidate) !== JSON.stringify(this.#state);
      const fault = operation === 'issue-test-grant' || this.#fault?.operation !== operation ? undefined : this.#fault;
      if (fault) this.#fault = undefined;
      if (fault?.mode === 'before-commit') return fail('storage-failure', 'commit-failed');
      this.#state = candidate;
      if (fault?.mode === 'after-commit') return fail(changed ? 'outcome-unknown' : 'storage-failure',
        changed ? 'commit-unconfirmed' : 'read-unconfirmed');
      return result;
    } catch (error) { return safeStorageError(error); }
  }

  async issueTestGrant(accountInput: unknown) {
    try {
      const accountId = safeId(accountInput), binding = this.#binding;
      if (!binding.config.queries.some(profile => profile.query.viewer.accountId === accountId)) return fail('unauthorized', 'account-unavailable');
      const credential = randomBytes(32).toString('hex'), fingerprint = credentialDigest(credential, binding);
      const grantId = await this.transact(binding, 'issue-test-grant', state => {
        if (state.grants.length >= binding.config.maxGrants) return fail('capacity', 'grant-capacity');
        if (state.grants.some(grant => grant.credentialDigest === fingerprint)) return fail('conflict', 'credential-conflict');
        const grantId = String(nextSequence(state));
        state.grants.push({ credentialDigest: fingerprint, grantId, accountId, views: [] });
        return grantId;
      });
      return response({ status: 'granted' as const, credential, grantId, accountId });
    } catch (error) { return failureResponse(error); }
  }
}

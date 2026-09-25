import { encodeParticipationCapture, restoreParticipationCapture } from '../../adapters/index-participation-capture/index';
import { copyInput, createFixedViewBinding, fields, safeId, type FixedViewBinding } from './config';
import { fail, failureInfo, failureResponse, response } from './errors';
import { credentialDigest, type FixedViewStore } from './memory';
import { bindExpected, nextSequence, nonnegative, parseHandle, sameHandle,
  type FixedViewGrant, type FixedViewHandle, type FixedViewState } from './state';

/** Internal finite simulated-history lifecycle. No request route, live source or financial operation. */
export class FixedParticipationViewService {
  readonly #binding: FixedViewBinding;
  #closed = false;

  constructor(private readonly store: FixedViewStore, config: unknown) {
    this.#binding = createFixedViewBinding(config);
  }

  close() { this.#closed = true; }
  #open() { if (this.#closed) return fail('closed', 'instance-closed'); }

  async #run<T extends object>(work: () => Promise<T>, attempted?: () => FixedViewHandle | undefined) {
    try {
      this.#open();
      const result = await work();
      this.#open();
      return result;
    } catch (error) {
      const failure = failureResponse(error), handle = attempted?.();
      return failureInfo(error)?.status === 'outcome-unknown' && handle ? response({ ...failure, handle }) : failure;
    }
  }

  #grant(state: FixedViewState, fingerprint: string) {
    this.#open();
    const grant = state.grants.find(value => value.credentialDigest === fingerprint);
    if (!grant) return fail('unauthorized', 'authorization-required');
    return grant;
  }

  #view(grant: FixedViewGrant, handle: FixedViewHandle) {
    const view = grant.views.find(value => value.handle.viewId === handle.viewId);
    if (!view || !sameHandle(view.handle, handle)) return fail('stale', 'view-unavailable');
    return view;
  }

  reserve(credential: unknown, requestInput: unknown, expectedInput: unknown) {
    let attempted: FixedViewHandle | undefined;
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding);
      const request = fields(copyInput(requestInput), ['viewId', 'queryId']);
      const viewId = safeId(request.viewId), queryId = safeId(request.queryId);
      const expected = copyInput(expectedInput, this.#binding.config.limits);
      const handle = await this.store.transact(this.#binding, 'reserve', state => {
        const grant = this.#grant(state, fingerprint);
        bindExpected(expected, queryId, grant.accountId, this.#binding.config);
        if (grant.views.some(view => view.handle.viewId === viewId)) return fail('conflict', 'view-exists');
        if (grant.views.length >= this.#binding.config.maxViewsPerGrant) return fail('capacity', 'view-capacity');
        attempted = Object.freeze({ realmId: this.#binding.config.realmId, grantId: grant.grantId,
          accountId: grant.accountId, viewId, queryId, generation: nextSequence(state) });
        grant.views.push({ handle: attempted, expected, encoded: null });
        return attempted;
      });
      return response({ status: 'pending' as const, handle });
    }, () => attempted);
  }

  refresh(credential: unknown, handleInput: unknown, expectedInput: unknown) {
    let attempted: FixedViewHandle | undefined;
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding), old = parseHandle(handleInput);
      const expected = copyInput(expectedInput, this.#binding.config.limits);
      const handle = await this.store.transact(this.#binding, 'refresh', state => {
        const grant = this.#grant(state, fingerprint), view = this.#view(grant, old);
        bindExpected(expected, old.queryId, grant.accountId, this.#binding.config);
        attempted = Object.freeze({ ...old, generation: nextSequence(state) });
        grant.views[grant.views.indexOf(view)] = { handle: attempted, expected, encoded: null };
        return attempted;
      });
      return response({ status: 'pending' as const, handle });
    }, () => attempted);
  }

  publish(credential: unknown, handleInput: unknown, packetInput: unknown) {
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding), handle = parseHandle(handleInput);
      const { config } = this.#binding;
      // Capture the finite input before the first asynchronous boundary; the core envelope is checked later.
      const packet = copyInput(packetInput, config.limits);
      const saved = await this.store.transact(this.#binding, 'publish-check', state => {
        const view = this.#view(this.#grant(state, fingerprint), handle);
        return { expected: view.expected, encoded: view.encoded };
      });
      this.#open();
      const capture = encodeParticipationCapture(saved.expected, packet, config.limits, config.maxEncodedBytes);
      if (capture.status !== 'encoded') return fail(capture.status, capture.reason);
      await this.store.transact(this.#binding, 'publish', state => {
        const view = this.#view(this.#grant(state, fingerprint), handle);
        if (JSON.stringify(view.expected) !== JSON.stringify(saved.expected)) return fail('stale', 'expectation-changed');
        if (view.encoded !== null && view.encoded !== capture.encoded) return fail('conflict', 'publication-conflict');
        view.encoded = capture.encoded;
        return null;
      });
      return response({ status: 'ready' as const, handle });
    });
  }

  observe(credential: unknown, handleInput: unknown) {
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding), handle = parseHandle(handleInput);
      const ready = await this.store.transact(this.#binding, 'observe', state =>
        this.#view(this.#grant(state, fingerprint), handle).encoded !== null);
      return response({ status: ready ? 'ready' as const : 'pending' as const, handle });
    });
  }

  read(credential: unknown, handleInput: unknown, pageIndexInput: unknown) {
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding), handle = parseHandle(handleInput);
      const pageIndex = nonnegative(pageIndexInput), { config } = this.#binding;
      const saved = await this.store.transact(this.#binding, 'read-check', state => {
        const view = this.#view(this.#grant(state, fingerprint), handle);
        return { expected: view.expected, encoded: view.encoded };
      });
      this.#open();
      const restored = saved.encoded === null ? null
        : restoreParticipationCapture(saved.expected, saved.encoded, config.limits, config.maxEncodedBytes);
      if (restored !== null && restored.status !== 'restored') return fail(restored.status, restored.reason);
      if (restored && pageIndex >= restored.result.pages.length) return fail('invalid', 'page-unavailable');
      await this.store.transact(this.#binding, 'read-final', state => {
        const view = this.#view(this.#grant(state, fingerprint), handle);
        if (view.encoded !== saved.encoded || JSON.stringify(view.expected) !== JSON.stringify(saved.expected)) {
          return fail('stale', 'capture-changed');
        }
        return null;
      });
      return restored ? response({ status: 'page' as const, handle, pageIndex, page: restored.result.pages[pageIndex],
        completion: restored.result.completion, sourceCoverage: restored.result.sourceCoverage })
        : response({ status: 'pending' as const, handle });
    });
  }

  release(credential: unknown, handleInput: unknown) {
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding), handle = parseHandle(handleInput);
      await this.store.transact(this.#binding, 'release', state => {
        const grant = this.#grant(state, fingerprint), view = this.#view(grant, handle);
        grant.views.splice(grant.views.indexOf(view), 1);
        return null;
      });
      return response({ status: 'released' as const, handle });
    });
  }

  revoke(credential: unknown) {
    return this.#run(async () => {
      const fingerprint = credentialDigest(credential, this.#binding);
      await this.store.transact(this.#binding, 'revoke', state => {
        const grant = this.#grant(state, fingerprint);
        state.grants.splice(state.grants.indexOf(grant), 1);
        return null;
      });
      return response({ status: 'revoked' as const });
    });
  }
}

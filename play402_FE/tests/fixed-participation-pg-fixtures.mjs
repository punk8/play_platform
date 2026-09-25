import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { historyFixture, cloneHistory } from './index-participation-pages-fixtures.mjs';

const require = createRequire(import.meta.url);
const { createFixedViewBinding } = require('../src/server/fixed-participation-view/index.ts');
const { validateState } = require('../src/server/fixed-participation-view/state.ts');

export const testCredential = 'a'.repeat(64);
export const sha = text => createHash('sha256').update(text).digest('hex');

export function configuration() {
  const input = historyFixture();
  return cloneHistory({ realmId: 'pg-fixed-test-realm', queries: [{ queryId: 'query-one',
    query: input.expected.query, source: input.expected.source }], limits: input.limits,
  maxEncodedBytes: 131072, maxGrants: 8, maxViewsPerGrant: 8, maxStateBytes: 1048576 });
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}

export function stateFixture({ config = configuration(), input = historyFixture(), empty = false, pending = false } = {}) {
  const binding = createFixedViewBinding(config);
  const handle = { realmId: config.realmId, grantId: '1', accountId: 'alice', viewId: 'view-one', queryId: 'query-one', generation: 2 };
  const encoded = JSON.stringify({ format: 'play402-participation-capture', schemaVersion: 1,
    content: ordered({ expected: input.expected, packet: input.packet }) });
  const raw = { schemaVersion: 1, realmId: config.realmId, bindingDigest: binding.digest, sequence: 2,
    grants: empty ? [] : [{ credentialDigest: sha(`fixed-participation-grant-v1:${binding.digest}:${testCredential}`),
      grantId: '1', accountId: 'alice', views: [{ handle, expected: input.expected, encoded: pending ? null : encoded }] }] };
  const state = validateState(raw, binding);
  return { config, binding, input, handle, state };
}

export function storedRow(state, revision = '1', slot = 1) {
  const stateText = JSON.stringify(state);
  return { realm_slot: slot, config_digest: state.bindingDigest, revision,
    state_digest: sha(stateText), state_text: stateText };
}

/** Semantic SQL double. It never connects to PostgreSQL or pretends to provide lock concurrency. */
export function fakePgPool(options = {}) {
  const shared = options.shared ?? { row: options.row === undefined ? null : cloneHistory(options.row) };
  const calls = [], releases = [];
  let connects = 0;
  return {
    shared, calls, releases,
    get connects() { return connects; },
    async connect() {
      connects++;
      if (options.connectFails) throw Error('private connection details');
      let staged = shared.row === null ? null : cloneHistory(shared.row);
      return {
        async query(query, parameters = []) {
          const sql = typeof query === 'string' ? query : query.text;
          const params = typeof query === 'string' ? parameters : (query.values ?? []);
          const normalized = sql.trim().replace(/\s+/g, ' ').toLowerCase();
          let kind;
          if (normalized === 'begin') kind = 'begin';
          else if (normalized === 'commit') kind = 'commit';
          else if (normalized === 'rollback') kind = 'rollback';
          else if (normalized.includes('current_database()')) kind = 'identity';
          else if (normalized.includes('pg_advisory_xact_lock')) kind = 'lock';
          else if (normalized.startsWith('select realm_slot from play402_fixed_views_v1.view_states')) kind = 'slots';
          else if (normalized.startsWith('select ') && normalized.includes('from play402_fixed_views_v1.view_states') && normalized.includes('state_text')) kind = 'read';
          else if (normalized.startsWith('insert into play402_fixed_views_v1.view_states')) kind = 'insert';
          else if (normalized.startsWith('update play402_fixed_views_v1.view_states')) kind = 'update';
          else assert.fail(`Unexpected SQL in independent test double: ${sql}`);
          calls.push({ kind, sql, parameters: cloneHistory(params) });
          if (kind === 'commit' && options.failAt === 'commit' && options.commitApplied !== false) shared.row = staged;
          if (options.failAt === kind || (kind === 'rollback' && options.rollbackFails)) throw Error(`private ${kind} failure`);
          if (kind === 'identity') {
            const rows = options.identity ?? [{ db: 'play402_local', role: 'play402_app' }];
            return { rows: cloneHistory(rows), rowCount: rows.length };
          }
          if (kind === 'begin') staged = shared.row === null ? null : cloneHistory(shared.row);
          if (kind === 'read') {
            const rows = options.readRows ?? (staged === null ? [] : [cloneHistory(staged)]);
            return { rows, rowCount: options.readRowCount ?? rows.length };
          }
          if (kind === 'slots') {
            const rows = (options.slots ?? []).map(realm_slot => ({ realm_slot }));
            return { rows, rowCount: rows.length };
          }
          if (kind === 'insert' || kind === 'update') {
            assert.equal(params.length, 6);
            await options.beforeWrite?.({ kind, parameters: params });
            if (options.writeResult) return cloneHistory(options.writeResult);
            if (kind === 'insert') {
              const [slot, realmId, configDigest, revision, stateDigest, stateText] = params;
              assert.equal(realmId, JSON.parse(stateText).realmId);
              staged = { realm_slot: slot, config_digest: configDigest, revision: String(revision), state_digest: stateDigest, state_text: stateText };
            } else {
              const [revision, stateDigest, stateText, realmId, configDigest, previousRevision] = params;
              assert.equal(realmId, JSON.parse(stateText).realmId);
              assert.equal(configDigest, staged.config_digest);
              assert.equal(String(previousRevision), staged.revision);
              staged = { ...staged, revision: String(revision), state_digest: stateDigest, state_text: stateText };
            }
            return { rows: [{ revision: staged.revision }], rowCount: 1 };
          }
          if (kind === 'commit') shared.row = staged;
          return { rows: [], rowCount: 0 };
        },
        release(discard = false) { releases.push(discard); },
      };
    },
  };
}

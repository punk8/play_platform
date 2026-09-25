import { parseScenarioScope } from '../../modules/foundation/context';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { clientAccount, clientBinding, clientScopeMatch, copyParticipationJson } from './participation-client-values';

export const localViewErrors = ['AUTH_REQUIRED', 'ACCESS_DENIED', 'INVALID_REQUEST', 'NOT_FOUND', 'NOT_READY', 'CURSOR_UNAVAILABLE', 'CAPACITY', 'QUERY_FAILED'] as const;
export type LocalViewError = typeof localViewErrors[number];
export function parseLocalSession(input: unknown) {
  const data = record(copyParticipationJson(input), ['scope', 'accounts', 'round', 'asset', 'pageSize'], 'local view session');
  const scope = parseScenarioScope(data.scope), binding = clientBinding({ round: data.round, asset: data.asset });
  clientScopeMatch(scope, binding.round.scope);
  if (!Array.isArray(data.accounts) || !data.accounts.length || data.accounts.length > 16) return invalid('session accounts');
  const accounts = data.accounts.map(item => { const account = clientAccount(item); clientScopeMatch(scope, account.scope); return account; });
  if (new Set(accounts.map(a => a.accountId)).size !== accounts.length) return invalid('duplicate account');
  const pageSize = revision(data.pageSize, 'page size');
  if (pageSize < 1 || pageSize > 20) return invalid('local page size');
  return Object.freeze({ scope, ...binding, accounts: Object.freeze(accounts), pageSize });
}
export type LocalSession = ReturnType<typeof parseLocalSession>;
/** Local HTTP envelope adds query correlation without changing batch-10 raw results. */
export function parseLocalReply(input: unknown, requestId: string) {
  const data = record(copyParticipationJson(input), ['schemaVersion', 'requestId', 'ok', 'data', 'error'], 'local reply');
  if (data.schemaVersion !== 1 || identifier(data.requestId, 'response request') !== requestId) return invalid('local reply correlation');
  if (data.ok === true) {
    record(data, ['schemaVersion', 'requestId', 'ok', 'data'], 'local success');
    if (!Object.hasOwn(data, 'data')) return invalid('local success data');
    return Object.freeze({ ok: true as const, data: data.data });
  }
  if (data.ok !== false) return invalid('local reply outcome');
  record(data, ['schemaVersion', 'requestId', 'ok', 'error'], 'local failure');
  const error = record(data.error, ['code'], 'local safe error');
  if (!localViewErrors.includes(error.code as LocalViewError)) return invalid('local error code');
  return Object.freeze({ ok: false as const, code: error.code as LocalViewError });
}

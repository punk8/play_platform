import { parseAtoms } from './money';
import { parseSimulatedAsset, type SimulatedAssetRef } from './references';
import { identifier, identifiers, invalid, record } from './validation';

/** Calculation facts only: no claim eligibility policy, delivery status or token formula. */
export type RewardAmount = Readonly<{ asset: SimulatedAssetRef } & (
  | { status: 'rules-pending'; ruleIds: readonly string[] }
  | { status: 'pending-calculation' }
  | { status: 'calculated'; amountAtoms: string; calculationReference: string }
  | { status: 'ineligible'; reasonCode: string }
  | { status: 'unavailable'; errorCode: string }
)>;

export function parseRewardAmount(value: unknown): RewardAmount {
  const data = record(value, ['status', 'asset', 'ruleIds', 'amountAtoms', 'calculationReference', 'reasonCode', 'errorCode'], 'reward amount');
  const asset = parseSimulatedAsset(data.asset);
  switch (data.status) {
    case 'rules-pending':
      record(value, ['status', 'asset', 'ruleIds'], 'pending reward');
      return Object.freeze({ status: data.status, asset, ruleIds: identifiers(data.ruleIds, 'ruleIds', false) });
    case 'pending-calculation':
      record(value, ['status', 'asset'], 'pending calculation');
      return Object.freeze({ status: data.status, asset });
    case 'calculated':
      record(value, ['status', 'asset', 'amountAtoms', 'calculationReference'], 'calculated reward');
      return Object.freeze({
        status: data.status, asset, amountAtoms: parseAtoms(data.amountAtoms).toString(),
        calculationReference: identifier(data.calculationReference, 'calculationReference'),
      });
    case 'ineligible':
      record(value, ['status', 'asset', 'reasonCode'], 'ineligible reward');
      return Object.freeze({ status: data.status, asset, reasonCode: identifier(data.reasonCode, 'reasonCode') });
    case 'unavailable':
      record(value, ['status', 'asset', 'errorCode'], 'unavailable reward');
      return Object.freeze({ status: data.status, asset, errorCode: identifier(data.errorCode, 'errorCode') });
    default:
      return invalid('reward status');
  }
}

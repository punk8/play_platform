import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractFunctionRevertedError, encodeAbiParameters, encodeErrorResult, parseAbi, parseAbiParameters } from 'viem';
import { roundsAbi } from '../src/lib/platform/abi.ts';
import { REVERT_ERRORS, revertName } from '../src/lib/platform/reverts.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '..', 'x402', 'out');
const WRITTEN = ['GenesisSale', 'SeatController', 'HouseRegistry', 'RewardDistributor', 'PartnerDistributor', 'GrowthBudgetGovernor', 'BondDepository', 'IssuanceController', 'SaleEscrow', 'HousePOTVault', 'SeatPowerController'];

const signature = item => {
  const type = input => input.type.startsWith('tuple') ? `(${input.components.map(type).join(',')})${input.type.slice(5)}` : input.type;
  return `${item.name}(${item.inputs.map(type).join(',')})`;
};
const listed = new Set(REVERT_ERRORS.map(signature));

test('RV01 the revert list holds every custom error of the contracts the pages send transactions to', { skip: !existsSync(OUT) && 'x402/out is not built here' }, () => {
  const missing = [];
  for (const name of WRITTEN) {
    const abi = JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8')).abi;
    for (const item of abi.filter(entry => entry.type === 'error')) if (!listed.has(signature(item))) missing.push(`${name}: ${signature(item)}`);
  }
  assert.deepEqual(missing, []);
});

test('RV02 a refusal the call ABI does not declare is still named; a string reason and an unknown selector are not', () => {
  const refusal = data => new ContractFunctionRevertedError({ abi: roundsAbi, data, functionName: 'buy' });
  assert.equal(revertName(refusal(encodeErrorResult({ abi: parseAbi(['error NotStarted()']), errorName: 'NotStarted' }))), 'NotStarted');
  assert.equal(revertName(refusal(encodeErrorResult({ abi: parseAbi(['error ERC20InsufficientBalance(address,uint256,uint256)']), errorName: 'ERC20InsufficientBalance', args: ['0x0000000000000000000000000000000000000001', 1n, 2n] }))), 'ERC20InsufficientBalance');
  const stringReason = `0x08c379a0${encodeAbiParameters(parseAbiParameters('string'), ['ERC20: transfer amount exceeds balance']).slice(2)}`;
  const withReason = refusal(stringReason);
  assert.equal(revertName(withReason), '');
  assert.equal(withReason.reason, 'ERC20: transfer amount exceeds balance');
  assert.equal(revertName(refusal('0xdeadbeef')), '');
});

test('RV03 every sentence the pages keep for a refusal names an error the contracts can raise', () => {
  const sources = {
    'components/platform/wallet-action.ts': /PLATFORM_REVERTS[^=]*= Object\.freeze\(\{([\s\S]*?)\}\);/,
    'components/platform/pol-claims.tsx': /const REVERT_REASON[^=]*= \{([\s\S]*?)\};/,
  };
  const names = new Set(REVERT_ERRORS.map(item => item.name));
  const dead = [];
  for (const [file, pattern] of Object.entries(sources)) {
    const body = readFileSync(join(ROOT, 'src', file), 'utf8').match(pattern);
    assert.ok(body, `${file}: the message map was not found`);
    for (const [, key] of body[1].matchAll(/^\s*([A-Za-z0-9_]+):/gm)) if (!names.has(key)) dead.push(`${file}: ${key}`);
  }
  assert.deepEqual(dead, []);
});

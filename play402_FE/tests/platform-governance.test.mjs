import test from 'node:test';
import assert from 'node:assert/strict';
import { timelockOperationId } from './platform-rehearsal/governance.ts';

// Reference computed with `cast keccak $(cast abi-encode "f(address,uint256,bytes,bytes32,bytes32)" …)`, the
// encoding OpenZeppelin's TimelockController.hashOperation uses.
const TARGET = '0x00000000000000000000000000000000000000aa';
const DATA = '0x3ccfd60b';
const SALT = `0x${'00'.repeat(31)}07`;

test('GV01 the Timelock operation id is abi.encode, as hashOperation computes it, not encodePacked', () => {
  assert.equal(timelockOperationId(TARGET, DATA, SALT), '0xc422a48336a2bb642dde5378770b8b4aded1fccf5cce5940fc0e863e265b7ca2');
});

test('GV02 value and predecessor are part of the id', () => {
  const base = timelockOperationId(TARGET, DATA, SALT);
  assert.notEqual(timelockOperationId(TARGET, DATA, SALT, 1n), base);
  assert.notEqual(timelockOperationId(TARGET, DATA, SALT, 0n, `0x${'11'.repeat(32)}`), base);
});

import assert from 'node:assert/strict';
import test from 'node:test';

// The recorded verification runtime is Node v20. A different runtime can report a passing suite
// while silently changing observable behaviour the strict boundary assertions depend on, so the
// suite states its own runtime requirement instead of trusting whichever `node` is on PATH.
const EXPECTED_MAJOR = 20;
const FOREIGN_RUNTIMES = ['bun', 'deno', 'workerd', 'graaljs'];

test('RG01 the suite runs on Node, not on a substitute runtime', () => {
  for (const runtime of FOREIGN_RUNTIMES) {
    assert.equal(process.versions[runtime], undefined,
      `Run the suite with the recorded Node runtime; ${runtime} reports different error and module behaviour.`);
  }
  assert.equal(process.release?.name, 'node');
  assert.equal(typeof process.versions.v8, 'string');
  assert.doesNotMatch(globalThis.navigator?.userAgent ?? 'Node.js', /bun|deno/i);
});

test('RG02 the Node major version matches the recorded verification runtime', () => {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  assert.equal(major, EXPECTED_MAJOR,
    `Recorded verification runtime is Node v${EXPECTED_MAJOR}; this process reports v${process.versions.node}.`);
});

test('RG03 thrown errors expose only the own keys the strict boundary assertions allow', () => {
  class Sample extends Error {
    constructor(code) {
      super('Sample message.');
      this.name = 'Sample';
      this.code = code;
    }
  }
  const allowed = ['stack', 'name', 'message', 'code'];
  const caught = (() => { try { throw new Sample('SAMPLE_CODE'); } catch (error) { return error; } })();
  for (const key of Reflect.ownKeys(caught)) {
    assert.ok(allowed.includes(key),
      `This runtime injects the extra error field ${String(key)}; strict error-shape assertions would misreport.`);
  }
  assert.equal(Object.hasOwn(caught, 'cause'), false);
  assert.equal(Object.hasOwn(new Error('plain'), 'name'), false);
});

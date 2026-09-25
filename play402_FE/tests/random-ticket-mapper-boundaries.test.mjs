import assert from 'node:assert/strict';
import test from 'node:test';
import { mapRandomToTicket, RandomTicketMapperError } from '../src/adapters/random-ticket-mapper/index.ts';

const valid = () => ({ randomWidthBits: 8, randomValue: '5', totalTickets: '3' });
const withPatch = patch => ({ ...valid(), ...patch });

const fixedMessages = {
  INVALID_MAPPING_INPUT: 'Random ticket mapping input is invalid.',
  RANDOM_WIDTH_BELOW_TICKET_COUNT: 'The declared random width cannot cover every ticket.',
};

function expectError(operation, code = 'INVALID_MAPPING_INPUT') {
  assert.throws(operation, error => {
    assert.ok(error instanceof RandomTicketMapperError);
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'RandomTicketMapperError');
    assert.equal(error.code, code);
    assert.equal(error.message, fixedMessages[code]);
    assert.match(error.message, /^[\x20-\x7e]+$/);
    assert.doesNotMatch(error.message, /secret|sensitive|private|https?:|\d{3,}/i);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    for (const key of Reflect.ownKeys(error)) {
      assert.ok(['stack', 'name', 'message', 'code'].includes(key), `Unexpected public error field: ${String(key)}`);
    }
    return true;
  });
}

test('RB01 exactly the three documented keys are accepted', () => {
  assert.equal(mapRandomToTicket(valid()).ticketNumber, '3');
  for (const key of ['randomWidthBits', 'randomValue', 'totalTickets']) {
    const input = valid();
    delete input[key];
    expectError(() => mapRandomToTicket(input));
  }
  expectError(() => mapRandomToTicket(withPatch({ secretKey: 'sensitive' })));
  expectError(() => mapRandomToTicket({ randomWidthBit: 8, randomValue: '5', totalTickets: '3' }));
  expectError(() => mapRandomToTicket({ ...valid(), [Symbol('secret')]: 1 }));
  expectError(() => mapRandomToTicket({}));
});

test('RB02 the random width must be a safe integer from 1 through 4096', () => {
  for (const randomWidthBits of [0, -1, -0, 1.5, NaN, Infinity, -Infinity, 4097, 2 ** 53, Number.MAX_SAFE_INTEGER,
    '256', true, null, 256n, undefined]) {
    expectError(() => mapRandomToTicket(withPatch({ randomWidthBits })));
  }
  assert.equal(mapRandomToTicket({ randomWidthBits: 1, randomValue: '1', totalTickets: '2' }).ticketNumber, '2');
  assert.equal(mapRandomToTicket({ randomWidthBits: 4096, randomValue: '0', totalTickets: '3' }).ticketNumber, '1');
});

test('RB03 the random value must be a canonical unsigned decimal string', () => {
  for (const randomValue of ['', '01', '00', '+1', '-1', ' 1', '1 ', '1.0', '1e3', '0x10', '\u0661', '\uff11',
    5, 5n, null, [], {}, new String('5')]) {
    expectError(() => mapRandomToTicket(withPatch({ randomValue })));
  }
  assert.equal(mapRandomToTicket(withPatch({ randomValue: '0' })).ticketNumber, '1');
});

test('RB04 the ticket total must be a canonical positive decimal string', () => {
  for (const totalTickets of ['0', '00', '01', '-1', '+3', ' 3', '3.0', '3e0', 3, 3n, null]) {
    expectError(() => mapRandomToTicket(withPatch({ totalTickets })));
  }
});

test('RB05 the random value must lie below two to the declared width', () => {
  for (const width of [1, 8, 256, 4096]) {
    const space = 1n << BigInt(width);
    expectError(() => mapRandomToTicket({ randomWidthBits: width, randomValue: String(space), totalTickets: '1' }));
    assert.equal(mapRandomToTicket({ randomWidthBits: width, randomValue: String(space - 1n), totalTickets: '1' }).ticketNumber, '1');
  }
});

test('RB06 a width that cannot cover every ticket is reported only for otherwise valid input', () => {
  const below = 'RANDOM_WIDTH_BELOW_TICKET_COUNT';
  expectError(() => mapRandomToTicket({ randomWidthBits: 1, randomValue: '0', totalTickets: '3' }), below);
  expectError(() => mapRandomToTicket({ randomWidthBits: 8, randomValue: '5', totalTickets: '257' }), below);
  expectError(() => mapRandomToTicket({ randomWidthBits: 256, randomValue: '0', totalTickets: String((1n << 256n) + 1n) }), below);
  assert.equal(mapRandomToTicket({ randomWidthBits: 8, randomValue: '255', totalTickets: '256' }).ticketNumber, '256');
  expectError(() => mapRandomToTicket({ randomWidthBits: 8, randomValue: '256', totalTickets: '257' }));
  expectError(() => mapRandomToTicket({ randomWidthBits: 8, randomValue: '01', totalTickets: '257' }));
  expectError(() => mapRandomToTicket({ randomWidthBits: 8, randomValue: '5', totalTickets: '257', extra: 1 }));
});

test('RB07 non-plain inputs, accessors and throwing proxies are rejected without running getters', () => {
  for (const input of [[], null, 'input', 5, undefined, new (class Holder { constructor() { Object.assign(this, valid()); } })(),
    Object.assign(Object.create({ inherited: true }), valid())]) {
    expectError(() => mapRandomToTicket(input));
  }
  assert.equal(mapRandomToTicket(Object.assign(Object.create(null), valid())).ticketNumber, '3');

  let getterRan = false;
  const accessor = valid();
  Object.defineProperty(accessor, 'randomValue', { enumerable: true, get() { getterRan = true; return '5'; } });
  expectError(() => mapRandomToTicket(accessor));
  assert.equal(getterRan, false);

  const hidden = valid();
  Object.defineProperty(hidden, 'randomValue', { enumerable: false, value: '5' });
  expectError(() => mapRandomToTicket(hidden));

  expectError(() => mapRandomToTicket(withPatch({ randomValue: { toString() { return '5'; } } })));
  expectError(() => mapRandomToTicket(new Proxy(valid(), { ownKeys() { throw new Error('secret sensitive detail'); } })));
  expectError(() => mapRandomToTicket(new Proxy(valid(), {
    getOwnPropertyDescriptor() { throw { secret: 'sensitive' }; },
  })));
});

test('RB08 representation limits reject oversized values and admit the widest supported value', () => {
  expectError(() => mapRandomToTicket(withPatch({ randomValue: `1${'0'.repeat(65536)}` })));
  const widest = String((1n << 4096n) - 1n);
  assert.equal(widest.length, 1234);
  const result = mapRandomToTicket({ randomWidthBits: 4096, randomValue: widest, totalTickets: '3' });
  assert.equal(result.outcome, 'unmappable');
  assert.equal(result.randomValue, widest);
});

test('RB09 every error code has one fixed public message and no extra fields', () => {
  expectError(() => mapRandomToTicket(withPatch({ randomValue: '-1' })));
  expectError(() => mapRandomToTicket(withPatch({ totalTickets: '0' })));
  expectError(() => mapRandomToTicket({ randomWidthBits: 2, randomValue: '1', totalTickets: '5' }), 'RANDOM_WIDTH_BELOW_TICKET_COUNT');
  expectError(() => mapRandomToTicket({ randomWidthBits: 3, randomValue: '1', totalTickets: '9' }), 'RANDOM_WIDTH_BELOW_TICKET_COUNT');
  const direct = new RandomTicketMapperError('INVALID_MAPPING_INPUT');
  assert.equal(direct.message, fixedMessages.INVALID_MAPPING_INPUT);
  assert.equal(direct.name, 'RandomTicketMapperError');
});

test('RB10 results cannot be altered and arbitrary thrown values are never inspected', () => {
  const result = mapRandomToTicket(valid());
  assert.throws(() => { result.ticketNumber = '1'; }, TypeError);
  assert.throws(() => { result.extra = true; }, TypeError);
  assert.equal(mapRandomToTicket(valid()).ticketNumber, '3');

  let inspected = false;
  const trap = () => { inspected = true; return undefined; };
  const thrown = new Proxy({}, { get: trap, has: trap, ownKeys: () => { inspected = true; return []; },
    getPrototypeOf: () => { inspected = true; return null; }, getOwnPropertyDescriptor: trap });
  expectError(() => mapRandomToTicket(new Proxy(valid(), { ownKeys() { throw thrown; } })));
  assert.equal(inspected, false);
});

test('RB11 a missing key cannot be read through a polluted object prototype', () => {
  const values = { randomWidthBits: 8, randomValue: '5', totalTickets: '3' };
  for (const key of Object.keys(values)) {
    const input = valid();
    delete input[key];
    Object.defineProperty(Object.prototype, key, { value: values[key], configurable: true, writable: true });
    try {
      expectError(() => mapRandomToTicket(input));
    } finally {
      delete Object.prototype[key];
    }
  }
  for (const key of Object.keys(values)) assert.equal(Object.hasOwn(Object.prototype, key), false);
});

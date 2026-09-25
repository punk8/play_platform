import test from 'node:test';
import assert from 'node:assert/strict';
import { DRUM, SEED_COUNT, MAX_TICKETS, TicketWorld, initializePhysics } from '../src/components/drum-3d/physics.ts';

await initializePhysics();
function assertContained(tickets) {
  for (const { body } of tickets) {
    const p = body.translation();
    assert.ok(Number.isFinite(p.x + p.y + p.z), 'body positions stay finite');
    assert.ok(Math.abs(p.x) < DRUM.halfLength, `ticket escaped end cap: ${p.x}`);
    assert.ok(Math.hypot(p.y - DRUM.centerY, p.z) < DRUM.radius + 0.03, `ticket escaped shell: ${JSON.stringify(p)}`);
  }
}
test('seeded pile remains inside the hollow drum after settling', () => {
  const chamber = new TicketWorld();
  try {
    for (let i = 0; i < 240; i++) chamber.step();
    assert.equal(chamber.tickets.length, SEED_COUNT);
    assertContained(chamber.tickets);
  } finally { chamber.dispose(); }
});
test('25 tickets fall through the opening, settle inside, and reset releases their bodies', () => {
  const chamber = new TicketWorld();
  try {
    chamber.setGateOpen(true);
    for (let n = 0; n < 25; n++) {
      const body = chamber.add(Math.sin(n) * 0.17, DRUM.centerY + DRUM.radius - 0.09, Math.cos(n) * 0.12, true,
        { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 });
      assert.ok(body);
      body.setLinvel({ x: 0.1, y: -1.6, z: 0.1 }, true);
      for (let i = 0; i < 5; i++) chamber.step();
    }
    chamber.setGateOpen(false);
    for (let i = 0; i < 420; i++) chamber.step();
    assert.equal(chamber.tickets.length, MAX_TICKETS);
    assertContained(chamber.tickets);
    assert.equal(chamber.add(0, 3, 0, true), null, 'render and physics capacity is bounded');
    chamber.reset();
    assert.equal(chamber.tickets.length, SEED_COUNT);
    assert.equal(chamber.world.bodies.len(), SEED_COUNT + 1, 'reset frees previous tickets and keeps the kinematic chamber');
  } finally { chamber.dispose(); }
});

test('a rotating chamber lifts tickets, keeps their identities and stops upright after two turns', () => {
  const chamber = new TicketWorld();
  try {
    const originalBodies = chamber.tickets.map(({ body }) => body.handle);
    const initialHeights = chamber.tickets.map(({ body }) => body.translation().y);
    const lifted = new Set();
    assert.equal(chamber.setGateOpen(true), true);
    assert.equal(chamber.startSpin(), false, 'cannot turn with the entry gate open');
    chamber.setGateOpen(false);
    assert.equal(chamber.startSpin(), true);
    assert.equal(chamber.startSpin(), false, 'repeated clicks cannot extend a turn');
    assert.equal(chamber.setGateOpen(true), false, 'entry gate stays shut throughout a turn');
    for (let frame = 0; frame < 250; frame++) {
      chamber.step();
      assertContained(chamber.tickets);
      chamber.tickets.forEach(({ body }, i) => {
        if (body.translation().y > initialHeights[i] + 0.5) lifted.add(i);
      });
    }
    assert.ok(lifted.size > 20, `the shell carries paper upward, not just its own mesh (${lifted.size} lifted)`);
    assert.equal(chamber.spin.active, false);
    assert.equal(chamber.spin.angle, -Math.PI * 4);
    assert.ok(Math.abs(chamber.chamber.rotation().x) < 0.00001, 'the hatch finishes at the top');
    assert.deepEqual(chamber.tickets.map(({ body }) => body.handle), originalBodies, 'spinning neither selects nor replaces tickets');
    assert.equal(chamber.setGateOpen(true), true, 'flight can use the gate after the turn');
    chamber.setGateOpen(false);
    assert.equal(chamber.startSpin(), true);
    for (let i = 0; i < 60; i++) chamber.step();
    chamber.reset();
    assert.equal(chamber.spin.active, false);
    assert.equal(chamber.spin.angle, 0);
    assert.equal(chamber.world.bodies.len(), SEED_COUNT + 1);
    assertContained(chamber.tickets);
  } finally { chamber.dispose(); }
});

test('tickets do not remain pinned to the roof after repeated turns, including a full 25-ticket addition', () => {
  const chamber = new TicketWorld();
  try {
    chamber.setGateOpen(true);
    for (let n = 0; n < 25; n++) {
      const body = chamber.add(Math.sin(n) * .16, DRUM.centerY + DRUM.radius - .09, Math.cos(n) * .12, true,
        { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 });
      body.setLinvel({ x: .1, y: -1.6, z: .1 }, true);
      for (let i = 0; i < 5; i++) chamber.step();
    }
    chamber.setGateOpen(false);
    for (let i = 0; i < 240; i++) chamber.step();
    const identities = chamber.tickets.map(({ body }) => body.handle);
    for (let cycle = 0; cycle < 4; cycle++) {
      assert.equal(chamber.startSpin(), true);
      for (let i = 0; i < 330; i++) chamber.step();
      assert.equal(chamber.spin.active, false);
      assertContained(chamber.tickets);
      assert.ok(chamber.tickets.every(({ body }) => body.translation().y < DRUM.centerY + .9),
        'all roof tickets drop back within 1.5 seconds of stopping');
      assert.deepEqual(chamber.tickets.map(({ body }) => body.handle), identities, 'release does not delete or replace tickets');
    }
  } finally { chamber.dispose(); }
});

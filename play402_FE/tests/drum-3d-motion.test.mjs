import test from 'node:test';
import assert from 'node:assert/strict';
import { DrumMotion, DRUM_TURN_DURATION, DRUM_TURN_ANGLE } from '../src/components/drum-3d/drum-motion.ts';

test('two-turn gesture eases in and out, never overshoots, and can be replayed', () => {
  for (const dt of [1 / 30, 1 / 60, 1 / 144, 0.17]) {
    const motion = new DrumMotion();
    assert.equal(motion.start(), true);
    assert.equal(motion.start(), false);
    let previous = 0;
    for (let i = 0; i < Math.ceil(DRUM_TURN_DURATION / dt) + 1; i++) {
      motion.step(dt);
      assert.ok(motion.angle <= previous, 'rotation always moves forward');
      assert.ok(motion.angle >= DRUM_TURN_ANGLE, 'no overshoot at any frame rate');
      previous = motion.angle;
    }
    assert.equal(motion.active, false);
    assert.equal(motion.angle, DRUM_TURN_ANGLE);
    assert.equal(motion.speed, 0);
    assert.equal(motion.elapsed, DRUM_TURN_DURATION);
    assert.equal(motion.start(), true);
    assert.equal(motion.cycles, 2);
    motion.step(0.01);
    assert.ok(Math.abs(motion.speed) < 0.01, 'starts gently');
    motion.step(3.98);
    assert.ok(Math.abs(motion.speed) < 0.01, 'ends gently');
    motion.reset();
    assert.equal(motion.active, false);
    assert.equal(motion.angle, 0);
    assert.equal(motion.cycles, 0);
  }
});

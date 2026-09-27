import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HOLD, readingLine, routeState, scrollDeltaForStage, storyProgress } from '../src/components/public/mechanism-progress.ts';
import { pointOnSegment, routeSegments, segmentPath } from '../src/components/public/mechanism-route.ts';
import { stages } from '../src/components/public/mechanism-stages.ts';

const close = (actual, expected, label, epsilon = 1e-6) => assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: ${actual} is not ${expected}`);
const count = stages.length;

const box = (top, bottom) => ({ top, bottom });

test('MECH01 story progress follows the reading line through each step and clamps outside them', () => {
  const even = [box(450, 650), box(650, 850), box(850, 1050), box(1050, 1250), box(1250, 1450)];
  assert.equal(storyProgress(400, even), 0, 'steps still below the line');
  close(storyProgress(450, even), 0, 'first step at the line');
  close(storyProgress(550, even), 0.1, 'halfway through the first step');
  close(storyProgress(950, even), 0.5, 'halfway through the third step');
  assert.equal(storyProgress(1600, even), 1, 'steps scrolled past');
  assert.equal(storyProgress(450, []), 0, 'an unmeasured list stays at the start');
});

test('MECH01b a taller or shorter step still spans exactly one stage', () => {
  const uneven = [box(0, 100), box(100, 500), box(500, 600), box(600, 700), box(700, 740)];
  close(storyProgress(300, uneven), 1.5 / 5, 'middle of the tall second step');
  close(storyProgress(720, uneven), 4.5 / 5, 'middle of the short last step');
  assert.equal(routeState(storyProgress(499, uneven), 5).stage, 1);
  assert.equal(routeState(storyProgress(500, uneven), 5).stage, 2);
});

test('MECH02 the reading line is the viewport centre beside the map and the open area below a stacked map', () => {
  assert.equal(readingLine(800, { left: 0, right: 600, bottom: 700 }, { left: 640, right: 1000 }), 400);
  assert.equal(readingLine(800, { left: 0, right: 375, bottom: 300 }, { left: 0, right: 375 }), 550);
  assert.equal(readingLine(800, { left: 0, right: 375, bottom: -40 }, { left: 0, right: 375 }), 400, 'a map scrolled away no longer shifts the line');
});

test('MECH03 the coin rests inside each stage node, then travels to the next one', () => {
  const start = routeState(0, count);
  assert.deepEqual({ stage: start.stage, segment: start.segment, travel: start.travel, complete: start.complete }, { stage: 0, segment: 0, travel: 0, complete: false });
  assert.deepEqual(start.fills, [0, 0, 0, 0, 0]);
  assert.equal(routeState((HOLD - 0.01) / count, count).travel, 0, 'still resting');
  const moving = routeState((HOLD + 1) / 2 / count, count);
  assert.ok(moving.travel > 0 && moving.travel < 1, 'travelling');
  close(moving.fills[0], moving.travel, 'the trail ends at the coin');
  const third = routeState(2 / count, count);
  assert.equal(third.stage, 2);
  assert.deepEqual(third.fills, [1, 1, 0, 0, 0]);
});

test('MECH04 the final stage returns the coin to the first node and completes the loop', () => {
  const end = routeState(1, count);
  assert.deepEqual({ stage: end.stage, segment: end.segment, travel: end.travel, complete: end.complete }, { stage: 4, segment: 4, travel: 1, complete: true });
  assert.deepEqual(end.fills, [1, 1, 1, 1, 1]);
  assert.equal(routeState(0.99, count).complete, false);
});

test('MECH05 the trail never shrinks while the reader scrolls forward', () => {
  let previous = -1;
  for (let step = 0; step <= 1000; step++) {
    const total = routeState(step / 1000, count).fills.reduce((sum, fill) => sum + fill, 0);
    assert.ok(total >= previous - 1e-9, `trail shrank at ${step / 1000}`);
    previous = total;
  }
});

test('MECH06 reduced motion moves the coin from node to node without travelling', () => {
  for (let step = 0; step < 1000; step++) {
    const route = routeState(step / 1000, count, true);
    assert.equal(route.travel, 0);
    assert.deepEqual(route.fills, route.fills.map((_, index) => index < route.stage ? 1 : 0));
  }
  assert.equal(routeState(1, count, true).complete, true);
});

test('MECH07 choosing a stage scrolls it to the reading line while the coin rests at its node', () => {
  const line = 420;
  const steps = [box(900, 1400), box(1400, 2100), box(2100, 2500), box(2500, 3100), box(3100, 3400)];
  for (let stage = 0; stage < count; stage++) {
    const delta = scrollDeltaForStage(stage, line, steps);
    const scrolled = steps.map(step => box(step.top - delta, step.bottom - delta));
    const route = routeState(storyProgress(line, scrolled), count);
    assert.equal(route.stage, stage);
    assert.equal(route.travel, 0);
  }
});

test('MECH08 the route is one closed loop through every stage node', () => {
  assert.equal(routeSegments.length, count);
  routeSegments.forEach((segment, index) => {
    const next = stages[(index + 1) % count];
    assert.deepEqual(segment.from, { x: stages[index].x, y: stages[index].y });
    assert.deepEqual(segment.to, { x: next.x, y: next.y });
    assert.match(segmentPath(segment), /^M[\d.]+ [\d.]+Q[\d.]+ [\d.]+ [\d.]+ [\d.]+$/);
  });
});

test('MECH09 the coin moves along each segment at an even pace and stops at its ends', () => {
  for (const segment of routeSegments) {
    const start = pointOnSegment(segment, -0.5);
    const end = pointOnSegment(segment, 1.5);
    close(start.x, segment.from.x, 'start x'); close(start.y, segment.from.y, 'start y');
    close(end.x, segment.to.x, 'end x'); close(end.y, segment.to.y, 'end y');
    const points = Array.from({ length: 11 }, (_, index) => pointOnSegment(segment, index / 10));
    const gaps = points.slice(1).map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y));
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
    for (const gap of gaps) assert.ok(Math.abs(gap - mean) / mean < 0.05, `uneven pace: ${gap} against ${mean}`);
  }
});

test('MECH10 the mechanism advances only with the reader, never on a timer', () => {
  const source = readFileSync(new URL('../src/components/public/mechanism.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /setInterval|setTimeout/);
});

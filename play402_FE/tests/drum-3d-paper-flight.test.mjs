import test from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Vector3 } from 'three';
import { createCurvedPaperGeometry } from '../src/components/drum-3d/decorations.ts';
import { createTicketFlightPath } from '../src/components/drum-3d/flight-path.ts';
import { DRUM, TICKET_HALF } from '../src/components/drum-3d/physics.ts';

test('the thin curved paper stays within its collision thickness and has printable front/back faces', () => {
  const geometry = createCurvedPaperGeometry({ w: .32, h: .22, halfThickness: .005, strength: .28, cols: 18, rows: 12, morph: false });
  try {
    const positions = geometry.getAttribute('position'), normals = geometry.getAttribute('normal'), uv = geometry.getAttribute('uv');
    let front = 0, back = 0, rim = 0, maxZ = -Infinity, minZ = Infinity;
    for (let i = 0; i < positions.count; i++) {
      const z = positions.getZ(i);
      assert.ok(Number.isFinite(z));
      assert.ok(Math.abs(z) < TICKET_HALF.z, 'the curve fits the existing thin collision envelope');
      assert.ok(Math.abs(Math.hypot(normals.getX(i), normals.getY(i), normals.getZ(i)) - 1) < .001);
      if (uv.getX(i) < 0) { rim++; continue; }
      if (normals.getZ(i) > .8) front++;
      if (normals.getZ(i) < -.8) back++;
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    assert.ok(front > 200 && back > 200 && rim > 0, 'both printed faces and separate unprinted edges exist');
    assert.ok(maxZ - minZ > .02, 'the paper has actual curvature');
  } finally { geometry.dispose(); }
});

const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
test('the original direct flight leaves the button and reaches the opening across screen sizes', () => {
  for (const width of [320, 390, 820, 1470]) for (const yaw of [-.35, .55, 1.12]) {
    const mobile = width <= 760, height = mobile ? 518 : width > 1450 ? 790 : 700;
    const camera = new PerspectiveCamera(32, width / height, .1, 80);
    let distance;
    if (mobile) {
      const viewHeight = 7 * height / width;
      distance = viewHeight / (2 * Math.tan(16 * Math.PI / 180));
      camera.setViewOffset(width, height, 0, height * (.5 - 3.05 / viewHeight), width, height);
    } else {
      distance = 6.4 / (Math.min(1, (width - 390) / 600) * 2 * Math.tan(16 * Math.PI / 180));
      camera.setViewOffset(width, height, -width * .215, 0, width, height);
    }
    camera.position.set(Math.sin(yaw) * Math.cos(.23) * distance, 1.8 + Math.sin(.23) * distance, Math.cos(yaw) * Math.cos(.23) * distance);
    camera.lookAt(new Vector3(0, 1.8, 0)); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    const layout = mobile ? { source: box(37, 421, width - 74, 54), controls: box(20, 350, width - 40, 168), copy: box(24, -295, width - 48, 295), mobile }
      : { source: box(width > 1000 ? 97 : 54, 630, width > 1000 ? 382 : 287, 60), controls: box(width > 1000 ? 73 : 30, 550, width > 1000 ? 430 : 335, 190), copy: box(30, 56, width > 1000 ? 540 : 370, 465), mobile };
    for (const ordinal of [0, 12, 24]) {
      const path = createTicketFlightPath(camera, width, height, layout, ordinal);
      const start = path.getPoint(0).project(camera);
      if (ordinal === 0) assert.ok(Math.abs((start.x + 1) * width / 2 - (layout.source.left + layout.source.width * .75)) < .01, 'starts at the original button position');
      assert.ok(path.getPoint(.92).y > path.getPoint(1).y, 'approaches from above');
      for (let step = 0; step <= 240; step++) {
        const point = path.getPoint(step / 240);
        assert.ok(point.toArray().every(Number.isFinite));

      }
      const end = path.getPoint(1);
      assert.ok(Math.abs(end.y - (DRUM.centerY + DRUM.radius - .09)) < 1e-8);
      assert.ok(Math.abs(end.x) + TICKET_HALF.x < DRUM.gateHalfWidth);
      assert.ok(Math.abs(end.z) <= .14);
    }
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Vector3, Texture, PerspectiveCamera } from 'three';
import { DieMotion, DIE_DURATION, DIE_SIZE, createDieGeometry, createDecorations } from '../src/components/drum-3d/decorations.ts';

test('every die face has recessed dark pips, including the three hidden faces', () => {
  const geometry = createDieGeometry();
  try {
    const positions = geometry.getAttribute('position'), colors = geometry.getAttribute('color');
    const faces = new Set();
    for (let i = 0; i < positions.count; i++) {
      if (colors.getX(i) > 0.04) continue;
      const p = [positions.getX(i), positions.getY(i), positions.getZ(i)];
      const axis = p.map(Math.abs).indexOf(Math.max(...p.map(Math.abs)));
      assert.ok(Math.abs(p[axis]) < DIE_SIZE / 2 - 0.005, 'dark pip vertices sit below the shell surface');
      faces.add(`${axis}:${Math.sign(p[axis])}`);
    }
    assert.equal(faces.size, 6, 'rolling must never expose a blank face');
  } finally { geometry.dispose(); }
});

test('the actual die mesh stays above the floor and settles after successive rolls', () => {
  const geometry = createDieGeometry(), motion = new DieMotion(), vertex = new Vector3();
  const positions = geometry.getAttribute('position');
  try {
    for (let round = 0; round < 4; round++) {
      assert.equal(motion.start(), true);
      assert.equal(motion.start(), false, 'repeated clicks do not stack rolls');
      for (let step = 0; step < Math.ceil(DIE_DURATION * 30) + 2; step++) {
        motion.update(1 / 30, false, false, false);
        assert.ok(motion.position.z >= 0.10 && motion.position.z <= 0.60);
        for (let i = 0; i < positions.count; i++) {
          vertex.fromBufferAttribute(positions, i).applyQuaternion(motion.rotation).add(motion.position);
          assert.ok(vertex.y >= 0.034, `mesh intersects floor: ${vertex.y}`);
          if (vertex.y < 0.58) assert.ok(vertex.x > 2.01, 'the low part of a rolling die clears the side of the base');
        }
      }
      assert.equal(motion.active, false);
      assert.equal(motion.position.z, round % 2 === 0 ? 0.60 : 0.10);
      assert.ok(Math.abs(motion.position.y - (0.035 + DIE_SIZE / 2)) < 1e-6);
    }
  } finally { geometry.dispose(); }
});

test('pause and reduced motion freeze a running roll; reset restores its starting pose', () => {
  const motion = new DieMotion(); motion.start(); motion.update(0.3, false, false, false);
  const before = { time: motion.elapsed, p: motion.position.toArray(), q: motion.rotation.toArray() };
  motion.update(1, true, true, false); motion.update(1, true, false, true);
  assert.deepEqual({ time: motion.elapsed, p: motion.position.toArray(), q: motion.rotation.toArray() }, before);
  motion.update(DIE_DURATION, false, false, false);
  assert.equal(motion.active, false);
  motion.reset();
  assert.equal(motion.rolls, 0); assert.equal(motion.elapsed, 0);
  assert.deepEqual(motion.position.toArray(), new DieMotion().position.toArray());
});

test('resting paper and folded scraps keep their contacts during a gust and return to rest', () => {
  const artwork = new Texture(), contact = new Texture(), decorations = createDecorations(artwork, contact);
  const camera = new PerspectiveCamera(32, 1.5, 0.1, 100);
  camera.position.set(6, 5, 10); camera.lookAt(0, 1.8, 0); camera.updateMatrixWorld();
  const paper = decorations.group.getObjectByName('resting-ticket');
  const scraps = decorations.group.children.filter(object => object.name.startsWith('ground-confetti-'));
  const grounded = [paper, ...scraps], vertex = new Vector3();
  const snapshot = () => grounded.map(mesh => [mesh.position.toArray(), mesh.quaternion.toArray(), [...mesh.morphTargetInfluences]]);
  const checkContacts = () => {
    for (const mesh of grounded) {
      let minY = Infinity, minZ = Infinity;
      for (let i = 0; i < mesh.geometry.getAttribute('position').count; i++) {
        mesh.getVertexPosition(i, vertex).applyMatrix4(mesh.matrixWorld);
        minY = Math.min(minY, vertex.y); minZ = Math.min(minZ, vertex.z);
      }
      assert.ok(minY >= 0.0329 && minY <= 0.0331, `${mesh.name} must keep a fixed floor contact: ${minY}`);
      if (mesh === paper) assert.ok(minZ >= 1.1589 && minZ <= 1.1591, 'leaning paper keeps contact outside the front of the base');
    }
  };
  try {
    assert.equal(scraps.length, 4);
    decorations.update(0, 0, false, false, camera); checkContacts();
    const idle = snapshot();
    decorations.update(1, 12, false, false, camera);
    assert.deepEqual(snapshot(), idle, 'grounded props have no idle drift');
    decorations.gust();
    for (let i = 1; i <= 180; i++) {
      decorations.update(1 / 60, 12 + i / 60, false, false, camera); checkContacts();
      if (i === 12) {
        assert.ok(paper.morphTargetInfluences[0] > 0.1, 'interaction flexes the paper');
        const paused = snapshot();
        decorations.update(1, 99, true, false, camera);
        assert.deepEqual(snapshot(), paused, 'pause freezes the actual paper deformation');
      }
    }
    assert.deepEqual(snapshot(), idle, 'all grounded props settle completely after the gust');
    decorations.gust(); decorations.update(0.1, 20, false, true, camera);
    assert.deepEqual(snapshot(), idle, 'reduced motion suppresses decorative gusts');
  } finally { decorations.dispose(); artwork.dispose(); contact.dispose(); }
});

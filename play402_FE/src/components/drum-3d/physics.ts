import RAPIER from '@dimforge/rapier3d-compat';
import { DrumMotion } from './drum-motion';

export const DRUM = { radius: 1.48, halfLength: 1.62, centerY: 2.12, gateHalfWidth: 0.56 };
export const DRUM_RIBS = [Math.PI / 2, Math.PI * 7 / 6, Math.PI * 11 / 6];
export const RIB_RADIUS = DRUM.radius - 0.005;
export const RIB_THICKNESS = 0.055;
export const TICKET_HALF = { x: 0.305, y: 0.208, z: 0.032 };
export const SEED_COUNT = 176;
export const MAX_FLIGHT = 25;
export const MAX_TICKETS = SEED_COUNT + MAX_FLIGHT;
export type TicketBody = { body: RAPIER.RigidBody; lime: boolean };
let initialization: Promise<void> | undefined;
export function initializePhysics() { return initialization ??= RAPIER.init(); }

export class TicketWorld {
  readonly world = new RAPIER.World({ x: 0, y: -7.4, z: 0 });
  readonly spin = new DrumMotion();
  readonly chamber: RAPIER.RigidBody;
  tickets: TicketBody[] = [];
  private gateColliders: RAPIER.Collider[] = [];
  private gateOpen = false;
  private randomState = 402;
  constructor() {
    this.world.timestep = 1 / 60;
    const { radius: r, halfLength: l, centerY: y, gateHalfWidth: g } = DRUM;
    this.chamber = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, y, 0));
    // A compound concave shell keeps the chamber hollow. The top has a real entry opening.
    const pieces = 48;
    for (let i = 0; i < pieces; i++) {
      const angle = (i + 0.5) / pieces * Math.PI * 2;
      const atGate = Math.cos(angle) > Math.cos(0.29);
      const spans = atGate ? [[-(l + g) / 2, (l - g) / 2], [(l + g) / 2, (l - g) / 2]] : [[0, l]];
      for (const [x, halfX] of spans) {
        this.world.createCollider(RAPIER.ColliderDesc.cuboid(halfX, 0.08, r * Math.PI / pieces + 0.025)
          .setTranslation(x, (r + 0.055) * Math.cos(angle), (r + 0.055) * Math.sin(angle))
          .setRotation({ x: Math.sin(angle / 2), y: 0, z: 0, w: Math.cos(angle / 2) }).setFriction(0.28), this.chamber);
      }
      if (atGate) this.gateColliders.push(this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(g, 0.08, r * Math.PI / pieces + 0.025)
          .setTranslation(0, (r + 0.055) * Math.cos(angle), (r + 0.055) * Math.sin(angle))
          .setRotation({ x: Math.sin(angle / 2), y: 0, z: 0, w: Math.cos(angle / 2) }).setFriction(0.28), this.chamber));
    }
    for (const sign of [-1, 1]) this.world.createCollider(RAPIER.ColliderDesc.cuboid(0.08, r + 0.2, r + 0.2)
      .setTranslation(sign * (l + 0.07), 0, 0).setFriction(0.2), this.chamber);
    // Round ribs overlap the shell, leaving no pocket that can pinch thin paper
    // against the upper wall. Their profile matches the rendered rods.
    for (const angle of DRUM_RIBS) this.world.createCollider(RAPIER.ColliderDesc.cylinder(l - 0.10, RIB_THICKNESS)
      .setTranslation(0, RIB_RADIUS * Math.cos(angle), RIB_RADIUS * Math.sin(angle))
      .setRotation({ x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }).setFriction(0.4), this.chamber);
    // The axle is also part of the collision scene.
    this.world.createCollider(RAPIER.ColliderDesc.cylinder(l, 0.065).setTranslation(0, y, 0)
      .setRotation({ x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }));
    this.reset();
  }
  setGateOpen(value: boolean) {
    if (this.spin.active && value) return false;
    this.gateOpen = value;
    for (const collider of this.gateColliders) collider.setEnabled(!value);
    return true;
  }
  startSpin() {
    if (this.gateOpen || !this.spin.start()) return false;
    for (const { body } of this.tickets) body.wakeUp();
    return true;
  }
  cancelSpin() {
    this.spin.reset();
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    this.chamber.setRotation(identity, true); this.chamber.setNextKinematicRotation(identity);
    this.chamber.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }
  private random() { this.randomState = (this.randomState * 1664525 + 1013904223) >>> 0; return this.randomState / 4294967296; }
  add(x: number, y: number, z: number, lime: boolean, rotation?: { x: number; y: number; z: number; w: number }) {
    if (this.tickets.length >= MAX_TICKETS) return null;
    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z)
      .setLinearDamping(0.6).setAngularDamping(1.5).setCcdEnabled(true).setCanSleep(true));
    body.setRotation(rotation ?? { x: 0.67, y: 0.19, z: 0.1, w: 0.711758385971 }, true);
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(TICKET_HALF.x, TICKET_HALF.y, TICKET_HALF.z)
      .setDensity(0.32).setFriction(0.52).setRestitution(0.01), body);
    this.tickets.push({ body, lime });
    return body;
  }
  reset() {
    this.cancelSpin(); this.setGateOpen(false);
    for (const ticket of this.tickets) this.world.removeRigidBody(ticket.body);
    this.tickets = []; this.randomState = 402;
    for (let i = 0; i < SEED_COUNT; i++) {
      const angle = this.random() * Math.PI * 2;
      const lean = 0.16 + this.random() * 0.18;
      const norm = Math.sqrt(0.5 + lean * lean);
      this.add((i % 5 - 2) * 0.57, DRUM.centerY - 0.91 + Math.floor(i / 20) * 0.23,
        (Math.floor(i / 5) % 4 - 1.5) * 0.45, this.random() > 0.43,
        { x: Math.sin(angle) * Math.SQRT1_2 / norm, y: lean / norm, z: 0, w: Math.cos(angle) * Math.SQRT1_2 / norm });
    }
    for (let i = 0; i < 270; i++) this.step();
  }
  step() {
    this.spin.step(this.world.timestep);
    const halfAngle = this.spin.angle / 2;
    this.chamber.setNextKinematicRotation({ x: Math.sin(halfAngle), y: 0, z: 0, w: Math.cos(halfAngle) });
    this.world.step();
    // Thin paper can tunnel or be squeezed through compound-collider seams.
    // Project its oriented support extent onto the exact chamber as a final constraint.
    // Flight paths hand bodies over only after entering the actual opening.
    for (const { body } of this.tickets) {
      if (body.isSleeping()) continue;
      const p = body.translation(), q = body.rotation(), v = body.linvel();
      const axes = [
        [1 - 2 * (q.y*q.y + q.z*q.z), 2 * (q.x*q.y + q.z*q.w), 2 * (q.x*q.z - q.y*q.w), TICKET_HALF.x],
        [2 * (q.x*q.y - q.z*q.w), 1 - 2 * (q.x*q.x + q.z*q.z), 2 * (q.y*q.z + q.x*q.w), TICKET_HALF.y],
        [2 * (q.x*q.z + q.y*q.w), 2 * (q.y*q.z - q.x*q.w), 1 - 2 * (q.x*q.x + q.y*q.y), TICKET_HALF.z],
      ];
      let corrected = false;
      const xLimit = DRUM.halfLength - axes.reduce((sum, a) => sum + Math.abs(a[0]) * a[3], .008);
      if (Math.abs(p.x) > xLimit) { p.x = Math.sign(p.x) * xLimit; if (p.x*v.x > 0) v.x = 0; corrected = true; }
      const dy = p.y - DRUM.centerY, r = Math.hypot(dy, p.z);
      if (r > .001) {
        const ny = dy / r, nz = p.z / r;
        const limit = DRUM.radius - axes.reduce((sum, a) => sum + Math.abs(ny*a[1] + nz*a[2]) * a[3], .01);
        if (r > limit) {
          p.y = DRUM.centerY + ny * limit; p.z = nz * limit;
          const outward = ny*v.y + nz*v.z;
          if (outward > 0) { v.y -= ny*outward; v.z -= nz*outward; }
          corrected = true;
        }
      }
      if (corrected) { body.setTranslation(p, false); body.setLinvel(v, false); }
    }
  }
  dispose() { this.world.free(); }
}

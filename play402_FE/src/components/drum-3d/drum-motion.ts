export const DRUM_TURN_DURATION = 4;
export const DRUM_TURN_ANGLE = -Math.PI * 4;
const ACCELERATION_TIME = 0.45;
const DECELERATION_TIME = 1.2;
const DECELERATION_START = DRUM_TURN_DURATION - DECELERATION_TIME;
const PEAK_SPEED = DRUM_TURN_ANGLE / (DRUM_TURN_DURATION - (ACCELERATION_TIME + DECELERATION_TIME) / 2);

/** A repeatable two-turn gesture, without any draw or ticket-selection state. */
export class DrumMotion {
  active = false;
  elapsed = 0;
  angle = 0;
  speed = 0;
  cycles = 0;

  start() {
    if (this.active) return false;
    this.active = true; this.elapsed = 0; this.angle = 0; this.speed = 0; this.cycles++;
    return true;
  }

  step(dt: number) {
    if (!this.active) return false;
    this.elapsed = Math.min(DRUM_TURN_DURATION, this.elapsed + Math.max(0, dt));
    const t = this.elapsed;
    if (t >= DRUM_TURN_DURATION) {
      this.active = false; this.angle = DRUM_TURN_ANGLE; this.speed = 0;
      return true;
    }
    if (t < ACCELERATION_TIME) {
      const phase = Math.PI * t / ACCELERATION_TIME;
      this.speed = PEAK_SPEED * (1 - Math.cos(phase)) / 2;
      this.angle = PEAK_SPEED * (t - ACCELERATION_TIME / Math.PI * Math.sin(phase)) / 2;
    } else if (t < DECELERATION_START) {
      this.speed = PEAK_SPEED;
      this.angle = PEAK_SPEED * (t - ACCELERATION_TIME / 2);
    } else {
      const s = t - DECELERATION_START, phase = Math.PI * s / DECELERATION_TIME;
      this.speed = PEAK_SPEED * (1 + Math.cos(phase)) / 2;
      this.angle = PEAK_SPEED * (DECELERATION_START - ACCELERATION_TIME / 2 +
        (s + DECELERATION_TIME / Math.PI * Math.sin(phase)) / 2);
    }
    return false;
  }

  reset() { this.active = false; this.elapsed = 0; this.angle = 0; this.speed = 0; this.cycles = 0; }
}

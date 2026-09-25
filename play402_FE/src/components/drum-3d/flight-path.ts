import * as THREE from 'three';
import { DRUM } from './physics';

type ScreenBox = { left: number; top: number; width: number; height: number };
export type FlightLayout = { source: ScreenBox; mobile: boolean };

/** Original direct toss from the button toward the top opening. */
export function createTicketFlightPath(camera: THREE.Camera, width: number, height: number, layout: FlightLayout, ordinal: number) {
  const ray = new THREE.Raycaster();
  const { source, mobile } = layout;
  ray.setFromCamera(new THREE.Vector2((source.left + source.width * .75) / width * 2 - 1,
    1 - (source.top + source.height * .4) / height * 2), camera);
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), new THREE.Vector3(0, 1, 2));
  const start = ray.ray.intersectPlane(plane, new THREE.Vector3())!;
  const jitter = Math.sin(ordinal * 12.9898) * .18;
  const a = start.add(new THREE.Vector3(jitter, .08 * (ordinal % 3), .03 * (ordinal % 5)));
  const b = a.clone().add(new THREE.Vector3(mobile ? -.6 : .9, 2.2, 1.2));
  const c = new THREE.Vector3(-.75 + jitter, 4.8 + (ordinal % 3) * .13, 1.05);
  const d = new THREE.Vector3(jitter, DRUM.centerY + DRUM.radius - .09, Math.cos(ordinal * 1.7) * .14);
  return new THREE.CubicBezierCurve3(a, b, c, d);
}

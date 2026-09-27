'use client';

import { useSyncExternalStore } from 'react';

const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const subscribe = (callback: () => void) => { const query = window.matchMedia(MOTION_QUERY); query.addEventListener('change', callback); return () => query.removeEventListener('change', callback); };
const snapshot = () => window.matchMedia(MOTION_QUERY).matches;
// Server markup assumes reduced motion so nothing moves before the preference is known.
const serverSnapshot = () => true;

export function useReducedMotion() {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

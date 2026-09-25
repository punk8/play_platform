import type { ReactNode } from 'react';

// The platform route group: Kingdom Overview at the root plus the six platform pages. Each page renders its own
// shell with the active navigation entry, so this layout only scopes metadata defaults.
export default function PlatformLayout({ children }: Readonly<{ children: ReactNode }>) {
  return children;
}

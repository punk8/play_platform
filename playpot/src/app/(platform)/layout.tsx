import type { ReactNode } from 'react';

// Home uses the public shell. Future platform routes remain in source behind temporary redirects.
export default function PlatformLayout({ children }: Readonly<{ children: ReactNode }>) {
  return children;
}

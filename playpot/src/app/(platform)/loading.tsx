import { PageHead } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';

/**
 * Shown the moment a platform page is opened, while it reads the ledger and the chain (a slow node can take seconds).
 * The frame stays in place; only the page body waits, and it says what it is doing.
 */
export default function Loading() {
  return <PlatformShell current="">
    <PageHead title="Reading the ledger…" />
    <div className="notice" role="status" aria-live="polite">
      <span className="lbl">One moment</span>
      <p>The figures on this page are read from the public ledger and the chain when it opens; nothing is shown before they arrive.</p>
    </div>
  </PlatformShell>;
}

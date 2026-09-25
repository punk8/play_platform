'use client';

import { useAccountModal, useConnectModal } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import { shortAddress } from '@/lib/platform/format';
import { Icon } from './icons';

/**
 * The wallet control of the top bar (and the rail's icon): opens the connect dialog, or shows the connected address
 * and opens the account dialog. The wallet providers are mounted once in the root layout, so every page shows the
 * same connection.
 */
export function WalletButton({ variant = 'bar' }: { variant?: 'bar' | 'rail' }) {
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { openAccountModal } = useAccountModal();
  const connected = Boolean(isConnected && address);
  const label = connected && address ? `Wallet ${shortAddress(address)}` : 'Connect wallet';
  const open = () => (connected ? openAccountModal?.() : openConnectModal?.());
  if (variant === 'rail') {
    return <button type="button" className={`wallet-btn${connected ? ' connected' : ''}`} aria-label={label} title={label} onClick={open}><Icon name="wallet" size={18} />{connected && <span className="dot live" />}</button>;
  }
  return connected && address
    ? <button type="button" className="btn ghost sm wallet-ctl connected" aria-label={label} onClick={open}><Icon name="wallet" className="ph-only" /><span className="dot live" /><span className="btn-text">{shortAddress(address)}</span></button>
    : <button type="button" className="btn ghost sm wallet-ctl" aria-label={label} onClick={open}><Icon name="wallet" /><span className="btn-text">Connect wallet</span></button>;
}

'use client';

import '@rainbow-me/rainbowkit/styles.css';
import { RainbowKitProvider, getDefaultConfig, lightTheme } from '@rainbow-me/rainbowkit';
import { coinbaseWallet, injectedWallet, metaMaskWallet, rainbowWallet, walletConnectWallet } from '@rainbow-me/rainbowkit/wallets';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { createConfig, http, WagmiProvider } from 'wagmi';
import { arbitrum, base, mainnet, optimism, polygon } from 'wagmi/chains';
import { site } from '@/lib/config';
import { robinhoodChain } from '@/lib/platform/chain';
import type { PublicChainConfig } from '@/lib/platform/public';

const PublicConfigContext = createContext<PublicChainConfig | null>(null);

/**
 * The chain, RPC, explorer and contract addresses the server read for this request. Every wallet action takes its
 * target from here; nothing in the browser reads the environment (see `publicConfig()`).
 */
export function usePublicConfig(): PublicChainConfig {
  const config = useContext(PublicConfigContext);
  if (config === null) throw new Error('Public configuration is missing: render inside <Providers config={publicConfig()}>.');
  return config;
}

// Signing a reservation needs no particular network; listing the common ones avoids "wrong network" prompts.
// Platform and Rollpot transactions need the platform chain (Robinhood Chain), which is listed first when configured.
function walletConfig(config: PublicChainConfig) {
  const platformChain = config.chainId ? robinhoodChain(config.chainId, config.rpcUrl, config.explorerUrl) : null;
  const chains = platformChain ? [platformChain, mainnet, base, arbitrum, optimism, polygon] as const : [mainnet, base, arbitrum, optimism, polygon] as const;
  // On the server there is no wallet to connect, and WalletConnect's storage reaches for the browser's indexedDB as
  // soon as its connector is built. The same chains with no connectors render the same page; the browser builds the
  // full configuration when it mounts.
  if (typeof window === 'undefined') {
    return createConfig({ chains, transports: Object.fromEntries(chains.map(chain => [chain.id, http()])), connectors: [], ssr: true });
  }
  return getDefaultConfig({
    appName: 'Playpot',
    appDescription: 'A little ticket. A big possibility. Reserve an early ticket for Round #1.',
    appUrl: site.url,
    appIcon: `${site.url}/playpot/brand-icon.png`,
    projectId: site.walletConnectProjectId || 'missing-walletconnect-project-id',
    chains,
    // The generic browser-wallet entry keeps less common extensions usable alongside the named ones.
    wallets: [{ groupName: 'Popular', wallets: [injectedWallet, metaMaskWallet, coinbaseWallet, rainbowWallet, walletConnectWallet] }],
    ssr: true,
  });
}

const theme = lightTheme({ accentColor: '#10110d', accentColorForeground: '#c9ed25', borderRadius: 'medium', fontStack: 'system', overlayBlur: 'small' });

export function Providers({ config, children }: { config: PublicChainConfig; children: ReactNode }) {
  // Built once per mount from the request's configuration, so the wallet knows the chain the server was pointed at.
  const [wagmi] = useState(() => walletConfig(config));
  const [queryClient] = useState(() => new QueryClient());
  return <PublicConfigContext.Provider value={config}>
    {/* The wallet dialogs follow the browser's language unless told otherwise; the site is English, so they are too. */}
    <WagmiProvider config={wagmi}><QueryClientProvider client={queryClient}><RainbowKitProvider theme={theme} modalSize="compact" locale="en-US" appInfo={{ appName: 'Playpot' }}>{children}</RainbowKitProvider></QueryClientProvider></WagmiProvider>
  </PublicConfigContext.Provider>;
}

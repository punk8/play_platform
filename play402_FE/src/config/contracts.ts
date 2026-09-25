/**
 * Contract Configuration
 *
 * Centralized configuration for contract addresses and chain settings.
 * Set DEV=true in .env.local to use testnet (base-sepolia)
 * Set DEV=false or remove it to use mainnet (base)
 */

export type SupportedChain = "base-sepolia" | "base";

interface ChainConfig {
  // Contract addresses
  paymentAddress: string;
  usdcAddress: string;
  p402TokenAddress: string;

  // USDC token configuration
  usdcName: string;
  usdcVersion: string;

  // Payment configuration
  entryAmount: string; // in USDC (with decimals)
  maxTimeoutSeconds: number;
}

interface ContractConfig extends ChainConfig {
  // Chain configuration
  chain: SupportedChain;

  // External service keys (shared across chains)
  walletConnectProjectId: string;
  onchainKitApiKey: string;
}

interface JackpotConfig {
  // Jackpot timing - UPDATE THIS MANUALLY for each jackpot round
  // Unix timestamp in milliseconds (use Date.now() or new Date().getTime())
  nextJackpotTime: number;

  // Whether jackpot feature is enabled
  enabled: boolean;
}

// Chain-specific configurations
const CHAIN_CONFIGS: Record<SupportedChain, ChainConfig> = {
  "base-sepolia": {
    paymentAddress: "0x81f6424979088C6F0918CBAaFe6B3212d75b1044",
    usdcAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    p402TokenAddress: "0x7d980e7e1bc70feB1F4fac0c384fBE8EF3c07f19",
    usdcName: "USDC",
    usdcVersion: "2",
    entryAmount: "1000000", // $1 USDC (6 decimals)
    maxTimeoutSeconds: 600, // 10 minutes
  },
  base: {
    paymentAddress: "0x81f6424979088C6F0918CBAaFe6B3212d75b1044", // TODO: Update this for mainnet
    usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    p402TokenAddress: "0x7d980e7e1bc70feB1F4fac0c384fBE8EF3c07f19",
    usdcName: "USD Coin",
    usdcVersion: "2",
    entryAmount: "1000000", // $1 USDC (6 decimals)
    maxTimeoutSeconds: 600, // 10 minutes
  },
};

// Detect DEV mode from environment variable
// If DEV=true, use base-sepolia (testnet), otherwise use base (mainnet)
const IS_DEV = process.env.NEXT_PUBLIC_DEV === "true";
const SELECTED_CHAIN: SupportedChain = IS_DEV ? "base-sepolia" : "base";

// Get the chain-specific config
const selectedChainConfig = CHAIN_CONFIGS[SELECTED_CHAIN];

export const CONTRACT_CONFIG: ContractConfig = {
  // Chain to use - automatically switches based on DEV environment variable
  chain: SELECTED_CHAIN,

  // Chain-specific settings
  ...selectedChainConfig,

  // External service keys (shared across all chains)
  walletConnectProjectId: "3eeaae8bb68ce7f0119ecdcff130a381",
  onchainKitApiKey: process.env.NEXT_PUBLIC_ONCHAINKIT_API_KEY ?? "",
};

// Export USDC addresses for backward compatibility
export const USDC_ADDRESSES: Record<SupportedChain, string> = {
  "base-sepolia": CHAIN_CONFIGS["base-sepolia"].usdcAddress,
  base: CHAIN_CONFIGS.base.usdcAddress,
};

// Helper function to get USDC address for current chain
export function getUSDCAddress(chain?: SupportedChain): string {
  return USDC_ADDRESSES[chain || CONTRACT_CONFIG.chain];
}

// Helper function to get config for a specific chain
export function getChainConfig(chain: SupportedChain): ChainConfig {
  return CHAIN_CONFIGS[chain];
}

// Helper function to validate configuration
export function validateConfig(): void {
  // Validate all chain configs
  Object.entries(CHAIN_CONFIGS).forEach(([chain, config]) => {
    if (!config.paymentAddress || !config.paymentAddress.startsWith("0x")) {
      console.warn(
        `Warning: Invalid payment address for ${chain}: ${config.paymentAddress}`
      );
    }

    if (!config.usdcAddress || !config.usdcAddress.startsWith("0x")) {
      throw new Error(
        `Invalid USDC address for ${chain}: ${config.usdcAddress}`
      );
    }
  });

  // Validate selected config
  if (
    !CONTRACT_CONFIG.paymentAddress ||
    !CONTRACT_CONFIG.paymentAddress.startsWith("0x")
  ) {
    throw new Error(
      `Invalid payment address in contract configuration for ${CONTRACT_CONFIG.chain}`
    );
  }

  if (
    !CONTRACT_CONFIG.usdcAddress ||
    !CONTRACT_CONFIG.usdcAddress.startsWith("0x")
  ) {
    throw new Error(
      `Invalid USDC address in contract configuration for ${CONTRACT_CONFIG.chain}`
    );
  }
}

// Run validation on import
validateConfig();

// ============================================
// JACKPOT CONFIGURATION
// ============================================
// UPDATE nextJackpotTime MANUALLY FOR EACH JACKPOT ROUND
// To set a new jackpot time:
// 1. Go to https://www.unixtimestamp.com/ or use JavaScript console
// 2. Convert your desired date/time to Unix timestamp in milliseconds
// 3. Update the nextJackpotTime value below
// Example: new Date('2025-11-01T12:00:00Z').getTime() = 1730462400000

export const JACKPOT_CONFIG: JackpotConfig = {
  // Next jackpot distribution time (Unix timestamp in milliseconds)
  // Default: 24 hours from now - UPDATE THIS!
  nextJackpotTime: 1763020800 * 1000,

  // Enable/disable jackpot feature
  enabled: true,
};

// Helper function to check if jackpot is currently active
export function isJackpotActive(): boolean {
  return JACKPOT_CONFIG.enabled && Date.now() < JACKPOT_CONFIG.nextJackpotTime;
}

// Helper function to check if jackpot has ended
export function hasJackpotEnded(): boolean {
  return JACKPOT_CONFIG.enabled && Date.now() >= JACKPOT_CONFIG.nextJackpotTime;
}

// Helper function to get time remaining in milliseconds
export function getJackpotTimeRemaining(): number {
  if (!JACKPOT_CONFIG.enabled) return 0;
  const remaining = JACKPOT_CONFIG.nextJackpotTime - Date.now();
  return Math.max(0, remaining);
}

// ============================================
// FACILITATOR CONFIGURATION
// ============================================
// Multiple facilitators with automatic fallback
// If the first facilitator fails, the system will automatically try the next one

interface FacilitatorConfig {
  name: string;
  config: {
    url: `${string}://${string}`;
    apiKey?: string;
    apiSecret?: string;
  };
}

export const FACILITATORS: FacilitatorConfig[] = [
  {
    name: "Coinbase CDP",
    config: {
      url: "https://api.cdp.coinbase.com/platform/v2/x402" as `${string}://${string}`,
      // API keys will be added from environment variables at runtime
    },
  },
  {
    name: "PayAI Network",
    config: {
      url: "https://facilitator.payai.network" as `${string}://${string}`,
      // No API key needed for PayAI facilitator
    },
  },
  {
    name: "Mogami Tech",
    config: {
      url: "https://facilitator.mogami.tech" as `${string}://${string}`,
      // No API key needed for Mogami facilitator
    },
  },
];

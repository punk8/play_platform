import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // CashPot keeps its hash routes and styles in its own built document.
  async rewrites() {
    return [{ source: '/cashpot', destination: '/cashpot/index.html' }];
  },
  // Keep the future financial platform reversible while the public introduction is live.
  async redirects() {
    return ['kingdom', 'founding', 'house', 'distributions', 'support', 'treasury', 'bond'].map(path => ({
      source: `/${path}/:path*`, destination: '/', permanent: false,
    }));
  },
  // Wallet SDKs pull optional React Native / logger modules that do not exist in a web build.
  webpack: (config) => {
    config.resolve.fallback = { ...config.resolve.fallback, "@react-native-async-storage/async-storage": false, "pino-pretty": false };
    // Optional x402 payment helpers referenced by the Coinbase SDK; this site never pays or charges.
    for (const id of ["@x402/core/client", "@x402/evm$", "@x402/evm/exact/client", "@x402/evm/upto/client", "@x402/svm/exact/client"]) config.resolve.alias[id] = false;
    return config;
  },
};

export default nextConfig;

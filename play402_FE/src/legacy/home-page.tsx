"use client";

// Preserved original homepage. The active homepage is the isolated local demo.

import { ConnectButton } from "@rainbow-me/rainbowkit";
import Link from "next/link";
import Image from "next/image";
import { useState, useEffect } from "react";
import {
  JACKPOT_CONFIG,
  isJackpotActive,
  hasJackpotEnded,
  getJackpotTimeRemaining,
  CONTRACT_CONFIG,
} from "@/config/contracts";

export default function HomePage() {
  const [, setPlayersOnline] = useState(() =>
    Math.floor(Math.random() * 50 + 120)
  );

  // Jackpot timer state
  const [timeRemaining, setTimeRemaining] = useState<number>(
    getJackpotTimeRemaining()
  );
  const [jackpotEnded, setJackpotEnded] = useState<boolean>(hasJackpotEnded());

  // Update jackpot timer every second
  useEffect(() => {
    const interval = setInterval(() => {
      const remaining = getJackpotTimeRemaining();
      setTimeRemaining(remaining);
      setJackpotEnded(hasJackpotEnded());
    }, 1000);

    return () => clearInterval(interval);
  }, []);

  // Format time remaining for display
  const formatTimeRemaining = (ms: number): string => {
    const seconds = Math.floor(ms / 1000);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;

    if (days > 0) {
      return `${days}d ${hours}h ${minutes}m ${secs}s`;
    } else if (hours > 0) {
      return `${hours}h ${minutes}m ${secs}s`;
    } else if (minutes > 0) {
      return `${minutes}m ${secs}s`;
    } else {
      return `${secs}s`;
    }
  };

  // Simulate fluctuating player count
  useEffect(() => {
    const fluctuatePlayers = setInterval(() => {
      setPlayersOnline((prev) => {
        // Randomly add or remove 1-5 players
        const change =
          Math.floor(Math.random() * 5 + 1) * (Math.random() > 0.5 ? 1 : -1);
        const newCount = prev + change;
        // Keep between 100-200
        return Math.max(100, Math.min(200, newCount));
      });
    }, 3000); // Update every 3 seconds

    return () => clearInterval(fluctuatePlayers);
  }, []);

  return (
    <div className="flex flex-col min-h-screen font-sans bg-[#0A0F1E] text-white">
      {/* Linea-style background - clean dark with subtle accents */}
      <div className="fixed inset-0 w-full h-screen overflow-hidden z-0">
        {/* Base navy background */}
        <div className="absolute inset-0 bg-[#0A0F1E]"></div>

        {/* Subtle gradient accents - much more refined */}
        <div className="absolute inset-0 opacity-30">
          <div className="absolute top-0 right-0 w-[800px] h-[800px] bg-indigo-600/20 rounded-full blur-3xl"></div>
          <div className="absolute bottom-0 left-0 w-[600px] h-[600px] bg-pink-600/15 rounded-full blur-3xl"></div>
        </div>

        {/* Grid pattern overlay for tech feel */}
        <div
          className="absolute inset-0 opacity-[0.02]"
          style={{
            backgroundImage:
              "linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)",
            backgroundSize: "50px 50px",
          }}
        ></div>

        {/* Gradient overlay for depth */}
        <div className="absolute inset-0 bg-linear-to-b from-transparent via-[#0A0F1E]/50 to-[#0A0F1E]"></div>
      </div>

      {/* Content wrapper with relative positioning */}
      <div className="relative z-10 flex flex-col min-h-screen">
        <header className="pt-4 px-4">
          <div className="flex justify-between items-center">
            <Link
              href="/"
              className="flex items-center"
            >
              <Image
                src="/Play402logo.png"
                alt="Play402 Logo"
                width={60}
                height={60}
                className="w-12 h-12 md:w-16 md:h-16 object-contain"
                priority
              />
            </Link>
            <ConnectButton />
          </div>
        </header>

        <main className="grow flex items-center justify-center py-12 px-4">
          <div className="max-w-6xl w-full">
            {/* Hero Section - Linea Style */}
            <div className="text-center mb-24 animate-fade-in max-w-5xl mx-auto">
              {/* Logo/Title - refined typography */}
              <div className="mb-12">
                <h1 className="text-6xl md:text-8xl font-bold mb-4 bg-linear-to-r from-white via-indigo-200 to-pink-200 bg-clip-text text-transparent tracking-tight">
                  PLAY402
                </h1>
                <div className="text-lg md:text-xl font-medium text-indigo-300 tracking-wide uppercase">
                  Decentralized Lottery Protocol
                </div>
              </div>

              {/* <p className="text-2xl md:text-3xl lg:text-5xl font-bold mb-6 text-white leading-tight px-4">
                Get 100 Tokens + Jackpot Chance with <br />
                <span className="bg-linear-to-r from-indigo-400 to-pink-400 bg-clip-text text-transparent">
                  $1 USDC
                </span>
              </p>
              <p className="text-lg md:text-xl text-gray-300 mb-16 max-w-3xl mx-auto px-4 leading-relaxed">
                Guaranteed tokens with every entry. Transparent, on-chain, and
                fair.
              </p> */}

              {/* CTA Button - sleek modern style */}
              <Link
                href="/lucky-draw"
                className="mb-5 inline-flex items-center gap-3 bg-indigo-600 hover:bg-indigo-700 text-white text-lg md:text-xl font-semibold py-5 px-10 rounded-full transition-all transform hover:scale-105 shadow-lg hover:shadow-indigo-500/50"
              >
                <span>Start Playing</span>
                <svg
                  className="w-5 h-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M13 7l5 5m0 0l-5 5m5-5H6"
                  />
                </svg>
              </Link>

              <div className="mt-8 flex items-center justify-center gap-8 text-sm text-gray-400">
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  Instant Results
                </span>
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  Provably Fair
                </span>
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  On-Chain
                </span>
              </div>
            </div>

            {/* Leaderboard & Recent Winners */}
            {/*
            <div className="mb-16 mt-24">
              <div className="text-center mb-10">
                <div className="inline-block bg-gradient-to-r from-purple-500 to-pink-500 text-white text-3xl md:text-4xl font-black px-8 py-3 rounded-full border-4 border-purple-300 shadow-2xl mb-4">
                  🏆 WINNERS 🏆
                </div>
                <p className="text-yellow-200 text-lg">
                  See who's winning big!
                </p>
              </div>

              <div className="bg-gradient-to-br from-yellow-900/50 to-orange-900/50 border-4 border-yellow-500 rounded-2xl p-6 shadow-2xl">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-2xl font-black text-yellow-300 flex items-center gap-2">
                    <span className="text-3xl">👑</span>
                    TOP WINNERS
                  </h3>
                  <div className="text-yellow-400 text-sm font-bold">
                    All Time
                  </div>
                </div>

                <div className="space-y-3">
                  {topWinners.map((winner, idx) => (
                    <div
                      key={idx}
                      className="bg-gradient-to-r from-gray-900/80 to-gray-800/80 border-2 border-yellow-600/30 rounded-xl p-4 hover:border-yellow-400 transition-all flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3">
                        <div className="shrink-0 w-8 h-8 bg-gradient-to-br from-yellow-400 to-orange-500 rounded-full flex items-center justify-center font-black text-black text-sm">
                          {idx + 1}
                        </div>
                        <div>
                          <div className="text-white font-mono text-sm break-all">
                            {winner.wallet}
                          </div>
                          <div className="text-yellow-400 text-xs font-bold">
                            {winner.prize}
                          </div>
                        </div>
                      </div>
                      <div className="text-left sm:text-right w-full sm:w-auto">
                        <div className="text-green-400 text-lg sm:text-xl font-black">
                          ${winner.amount.toFixed(2)}
                        </div>
                        <div className="text-gray-400 text-xs">
                          {winner.time}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            */}

            {/* Prize Categories - Lottery Ticket Style */}

            {/* Jackpot Feature - Eye-catching Hero */}
            <div className="mb-24">
              <div className="max-w-4xl mx-auto">
                <div className="relative bg-linear-to-br from-pink-900/60 to-purple-900/60 backdrop-blur-sm border-2 border-pink-500/50 rounded-3xl p-6 md:p-12 lg:p-16 hover:border-pink-400/70 transition-all shadow-2xl overflow-hidden">
                  {/* Animated decorative elements */}
                  <div className="absolute -top-4 -right-4 w-32 h-32 bg-pink-500/30 rounded-full blur-3xl animate-pulse"></div>
                  <div
                    className="absolute -bottom-4 -left-4 w-40 h-40 bg-purple-500/30 rounded-full blur-3xl animate-pulse"
                    style={{ animationDelay: "1s" }}
                  ></div>
                  <div
                    className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-48 h-48 bg-indigo-500/20 rounded-full blur-3xl animate-pulse"
                    style={{ animationDelay: "0.5s" }}
                  ></div>

                  <div className="relative text-center">
                    {/* Star icon */}
                    <div className="w-20 h-20 bg-pink-500/30 rounded-full flex items-center justify-center mx-auto mb-8 animate-pulse">
                      <svg
                        className="w-10 h-10 text-pink-300"
                        fill="currentColor"
                        viewBox="0 0 20 20"
                      >
                        <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                      </svg>
                    </div>

                    {/* Main heading */}
                    <h2 className="text-5xl md:text-6xl lg:text-7xl font-bold text-transparent bg-clip-text bg-linear-to-r from-pink-200 via-pink-100 to-purple-200 mb-6">
                      Jackpot Opportunity
                    </h2>

                    {/* Jackpot Timer */}
                    {JACKPOT_CONFIG.enabled && (
                      <div className="mb-8 max-w-2xl mx-auto">
                        <div className="bg-black/30 border-2 border-yellow-400/50 rounded-2xl p-6 backdrop-blur-sm">
                          {!jackpotEnded && isJackpotActive() ? (
                            <>
                              <div className="flex items-center justify-center gap-2 mb-3">
                                <svg
                                  className="w-6 h-6 text-yellow-400 animate-pulse"
                                  fill="currentColor"
                                  viewBox="0 0 20 20"
                                >
                                  <path d="M10 2a6 6 0 00-6 6v3.586l-.707.707A1 1 0 004 14h12a1 1 0 00.707-1.707L16 11.586V8a6 6 0 00-6-6zM10 18a3 3 0 01-3-3h6a3 3 0 01-3 3z" />
                                </svg>
                                <h3 className="text-xl font-bold text-white">
                                  Next Jackpot Draw
                                </h3>
                              </div>
                              <div className="text-center">
                                <div
                                  className="text-4xl md:text-5xl font-bold text-transparent bg-clip-text bg-linear-to-r from-yellow-400 to-pink-400 mb-2 font-mono"
                                  suppressHydrationWarning
                                >
                                  {formatTimeRemaining(timeRemaining)}
                                </div>
                                <p className="text-pink-100 text-sm">
                                  Enter now for a chance to win!
                                </p>
                              </div>
                            </>
                          ) : (
                            <div className="text-center">
                              <div className="flex items-center justify-center gap-2 mb-3">
                                <svg
                                  className="w-6 h-6 text-green-400"
                                  fill="currentColor"
                                  viewBox="0 0 20 20"
                                >
                                  <path
                                    fillRule="evenodd"
                                    d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                                    clipRule="evenodd"
                                  />
                                </svg>
                                <h3 className="text-xl font-bold text-white">
                                  Jackpot Distributed
                                </h3>
                              </div>
                              <p className="text-pink-100 text-base mb-2">
                                Last jackpot has been distributed to the lucky
                                winner!
                              </p>
                              <p className="text-yellow-300 text-sm font-medium">
                                Next round will start soon. Stay tuned!
                              </p>
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Subheading */}
                    <p className="text-xl md:text-2xl lg:text-3xl text-pink-100 mb-4 font-semibold leading-relaxed">
                      Play with just{" "}
                      <span className="text-white font-bold">$1 USDC</span>
                      <br />
                      get{" "}
                      <span className="text-yellow-300 font-bold">
                        100 play402 tokens
                      </span>{" "}
                      instantly,
                      <br />
                      and a chance to win{" "}
                      <span className="text-pink-300 font-bold">
                        50% of the jackpot pool
                      </span>
                      .
                    </p>

                    {/* Feature badge */}
                    <div className="inline-flex items-center justify-center gap-2 md:gap-3 bg-linear-to-r from-yellow-400/20 to-orange-400/20 border-2 border-yellow-300/60 rounded-full px-4 md:px-10 py-3 md:py-5 mb-6 animate-pulse shadow-lg shadow-yellow-500/20">
                      <svg
                        className="w-5 h-5 md:w-7 md:h-7 text-yellow-300 shrink-0"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2.5}
                          d="M13 10V3L4 14h7v7l9-11h-7z"
                        />
                      </svg>
                      <p className="text-base md:text-xl lg:text-2xl text-pink-200/90 font-medium text-center">
                        <span className="text-yellow-300 font-bold">
                          10000x or more{" "}
                        </span>
                        with small investment
                      </p>
                      <svg
                        className="w-4 h-4 md:w-6 md:h-6 text-yellow-300 shrink-0"
                        fill="currentColor"
                        viewBox="0 0 20 20"
                      >
                        <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                      </svg>
                    </div>

                    {/* Stats row */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-8 max-w-3xl mx-auto">
                      <div className="bg-white/10 backdrop-blur-sm rounded-xl p-4">
                        <div className="text-3xl font-bold text-white mb-1">
                          $1
                        </div>
                        <div className="text-pink-200 text-sm">Entry Cost</div>
                      </div>
                      <div className="bg-white/10 backdrop-blur-sm rounded-xl p-4">
                        <div className="text-3xl font-bold text-white mb-1">
                          50%
                        </div>
                        <div className="text-pink-200 text-sm">Pool Share</div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* <div className="mb-16">
              <div className="relative bg-gradient-to-br from-indigo-600 via-purple-600 to-pink-600 border-8 border-purple-400 rounded-3xl p-10 shadow-2xl overflow-hidden">

                <div className="absolute inset-0 opacity-20">
                  <div className="absolute top-10 left-20 text-5xl animate-pulse">
                    🎟️
                  </div>
                  <div
                    className="absolute top-1/3 right-20 text-4xl animate-pulse"
                    style={{ animationDelay: "1s" }}
                  >
                    💎
                  </div>
                  <div
                    className="absolute bottom-10 left-1/4 text-6xl animate-pulse"
                    style={{ animationDelay: "2s" }}
                  >
                    🎰
                  </div>
                </div>

                <div className="relative text-center mb-8 px-4">
                  <div className="text-5xl md:text-7xl mb-4 animate-bounce">
                    🎟️
                  </div>
                  <h2 className="text-2xl sm:text-3xl md:text-4xl lg:text-5xl font-black text-white mb-4 tracking-tight drop-shadow-lg">
                    PLAY402 TOKENS = BIGWIN TICKETS!
                  </h2>
                  <p className="text-base md:text-lg lg:text-xl xl:text-2xl text-white font-bold max-w-3xl mx-auto drop-shadow-md mb-6">
                    Every Play402 token you hold is a ticket to the jackpot
                    distribution!
                  </p>
                  <p className="text-yellow-300 text-xl md:text-2xl lg:text-3xl font-black max-w-3xl mx-auto">
                    More Tokens = More Chances to Win Big! 💰
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-6 max-w-5xl mx-auto">
                  <div className="bg-white/10 backdrop-blur-sm border-4 border-white/30 p-6 rounded-2xl text-center transform hover:scale-105 transition-all">
                    <div className="text-6xl mb-3 animate-bounce">🎫</div>
                    <div className="text-white font-black text-xl mb-2">
                      COLLECT TOKENS
                    </div>
                    <div className="text-white/90 text-sm font-semibold">
                      Win Play402 tokens with every draw or buy them directly
                    </div>
                  </div>

                  <div className="bg-white/10 backdrop-blur-sm border-4 border-white/30 p-6 rounded-2xl text-center transform hover:scale-105 transition-all">
                    <div className="text-6xl mb-3 animate-bounce">📊</div>
                    <div className="text-white font-black text-xl mb-2">
                      INCREASE YOUR ODDS
                    </div>
                    <div className="text-white/90 text-sm font-semibold">
                      The more tokens you hold, the higher your share of the
                      jackpot
                    </div>
                  </div>

                  <div className="bg-white/10 backdrop-blur-sm border-4 border-white/30 p-6 rounded-2xl text-center transform hover:scale-105 transition-all">
                    <div className="text-6xl mb-3 animate-bounce">🏆</div>
                    <div className="text-white font-black text-xl mb-2">
                      GET DISTRIBUTED
                    </div>
                    <div className="text-white/90 text-sm font-semibold">
                      When jackpots hit, token holders automatically get their
                      share
                    </div>
                  </div>
                </div>

                <div className="mt-8 text-center">
                  <div className="inline-block bg-yellow-400 text-black font-black text-lg px-8 py-4 rounded-full border-4 border-yellow-200 shadow-xl">
                    💡 Hold 1,000 tokens? Get 10x the jackpot distribution of
                    someone with 100 tokens!
                  </div>
                </div>

                <div className="mt-8 text-center">
                  <div className="bg-gradient-to-r from-yellow-400 to-orange-500 border-4 border-yellow-300 rounded-2xl p-4 md:p-6 max-w-3xl mx-auto shadow-2xl">
                    <p className="text-black text-lg sm:text-xl md:text-2xl lg:text-3xl font-black mb-3">
                      🎯 TOTAL PLAY402 TOKENS: 4,020,000 🎯
                    </p>
                    <p className="text-black text-sm sm:text-base md:text-lg lg:text-xl font-bold">
                      ⏰ Draw earlier = MORE tokens! Later draws = smaller
                      portions ⏰
                    </p>
                  </div>
                </div>
              </div>
            </div> */}

            {/* Token Economics Section */}
            <div className="mb-24">
              <div className="max-w-5xl mx-auto">
                <div className="relative bg-linear-to-br from-yellow-900/50 to-orange-900/50 backdrop-blur-sm border-2 border-yellow-500/50 rounded-3xl p-8 md:p-12 shadow-2xl overflow-hidden">
                  {/* Animated background elements */}
                  <div className="absolute -top-4 -right-4 w-32 h-32 bg-yellow-500/20 rounded-full blur-3xl animate-pulse"></div>
                  <div
                    className="absolute -bottom-4 -left-4 w-40 h-40 bg-orange-500/20 rounded-full blur-3xl animate-pulse"
                    style={{ animationDelay: "1s" }}
                  ></div>

                  <div className="relative text-center">
                    {/* Icon */}
                    <div className="w-20 h-20 bg-yellow-500/30 rounded-full flex items-center justify-center mx-auto mb-6">
                      <svg
                        className="w-10 h-10 text-yellow-300"
                        fill="currentColor"
                        viewBox="0 0 20 20"
                      >
                        <path d="M8.433 7.418c.155-.103.346-.196.567-.267v1.698a2.305 2.305 0 01-.567-.267C8.07 8.34 8 8.114 8 8c0-.114.07-.34.433-.582zM11 12.849v-1.698c.22.071.412.164.567.267.364.243.433.468.433.582 0 .114-.07.34-.433.582a2.305 2.305 0 01-.567.267z" />
                        <path
                          fillRule="evenodd"
                          d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-13a1 1 0 10-2 0v.092a4.535 4.535 0 00-1.676.662C6.602 6.234 6 7.009 6 8c0 .99.602 1.765 1.324 2.246.48.32 1.054.545 1.676.662v1.941c-.391-.127-.68-.317-.843-.504a1 1 0 10-1.51 1.31c.562.649 1.413 1.076 2.353 1.253V15a1 1 0 102 0v-.092a4.535 4.535 0 001.676-.662C13.398 13.766 14 12.991 14 12c0-.99-.602-1.765-1.324-2.246A4.535 4.535 0 0011 9.092V7.151c.391.127.68.317.843.504a1 1 0 101.511-1.31c-.563-.649-1.413-1.076-2.354-1.253V5z"
                          clipRule="evenodd"
                        />
                      </svg>
                    </div>

                    {/* Main heading */}
                    <h2 className="text-4xl md:text-5xl lg:text-6xl font-bold text-transparent bg-clip-text bg-linear-to-r from-yellow-300 via-yellow-100 to-orange-300 mb-6">
                      Fixed Token Supply
                    </h2>

                    {/* Key message */}
                    <div className="mb-8 max-w-3xl mx-auto">
                      <p className="text-2xl md:text-3xl text-white font-bold mb-4">
                        Only 4,020,000 P402 Tokens
                      </p>
                      <p className="text-lg md:text-xl text-yellow-100 leading-relaxed mb-6">
                        Each mint decreases the available supply.{" "}
                        <span className="font-bold text-yellow-300">
                          The earlier you mint, the more tokens you get!
                        </span>
                      </p>

                      {/* Token Address */}
                      <div className="bg-black/40 border border-yellow-400/30 rounded-lg p-4 inline-block">
                        <p className="text-sm text-yellow-200 mb-1">
                          P402 Token Address:
                        </p>
                        <div className="flex items-center gap-2">
                          <code className="text-white font-mono text-sm break-all">
                            {CONTRACT_CONFIG.p402TokenAddress}
                          </code>
                          <button
                            onClick={() => {
                              navigator.clipboard.writeText(
                                CONTRACT_CONFIG.p402TokenAddress
                              );
                            }}
                            className="text-yellow-400 hover:text-yellow-300 transition-colors flex-shrink-0"
                            title="Copy address"
                          >
                            <svg
                              className="w-5 h-5"
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                              />
                            </svg>
                          </button>
                          <a
                            href={`https://basescan.org/token/${CONTRACT_CONFIG.p402TokenAddress}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-yellow-400 hover:text-yellow-300 transition-colors flex-shrink-0"
                            title="View on BaseScan"
                          >
                            <svg
                              className="w-5 h-5"
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth={2}
                                d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                              />
                            </svg>
                          </a>
                        </div>
                      </div>
                    </div>

                    {/* Visual representation */}
                    <div className="bg-black/30 border-2 border-yellow-400/50 rounded-2xl p-6 md:p-8 max-w-3xl mx-auto mb-8">
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                        <div className="text-center">
                          <div className="text-green-400 text-3xl md:text-4xl font-bold mb-2">
                            Early
                          </div>
                          <div className="text-white text-lg font-semibold mb-1">
                            More Tokens
                          </div>
                          <div className="text-gray-400 text-sm">
                            Higher rewards per mint
                          </div>
                        </div>

                        <div className="flex items-center justify-center">
                          <svg
                            className="w-8 h-8 md:w-12 md:h-12 text-yellow-400"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M13 7l5 5m0 0l-5 5m5-5H6"
                            />
                          </svg>
                        </div>

                        <div className="text-center">
                          <div className="text-orange-400 text-3xl md:text-4xl font-bold mb-2">
                            Later
                          </div>
                          <div className="text-white text-lg font-semibold mb-1">
                            Fewer Tokens
                          </div>
                          <div className="text-gray-400 text-sm">
                            Lower rewards per mint
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Call to action message */}
                    <div className="inline-flex items-center justify-center gap-3 bg-linear-to-r from-yellow-400 to-orange-400 text-black text-xl md:text-2xl font-bold px-8 py-4 rounded-full shadow-xl">
                      <svg
                        className="w-6 h-6"
                        fill="currentColor"
                        viewBox="0 0 20 20"
                      >
                        <path
                          fillRule="evenodd"
                          d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z"
                          clipRule="evenodd"
                        />
                      </svg>
                      <span>Don&apos;t miss out - Start earning now!</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Social Rewards Section */}
            <div className="mb-24">
              <div className="max-w-5xl mx-auto">
                {/* Section header */}
                <div className="text-center mb-12">
                  <div className="text-indigo-400 text-sm font-medium uppercase tracking-wider mb-3">
                    Community Rewards
                  </div>
                  <h2 className="text-4xl md:text-5xl font-bold text-white mb-4">
                    Share & Earn
                  </h2>
                </div>

                {/* CTA Banner */}
                <div className="bg-linear-to-r from-indigo-900/50 to-pink-900/50 backdrop-blur-sm border border-indigo-500/30 rounded-xl p-8 text-center">
                  <p className="text-white text-xl md:text-2xl mb-6 leading-relaxed">
                    The most viral tweets with{" "}
                    <span className="font-bold text-indigo-300">#Play402</span>{" "}
                    earn <span className="font-bold text-pink-400">25%</span> of
                    the total pool —<br />
                    because in this lottery, you don&apos;t just play…{" "}
                    <span className="font-bold text-transparent bg-clip-text bg-linear-to-r from-indigo-300 to-pink-300">
                      you amplify
                    </span>
                    .
                  </p>

                  {/* Share on X Button */}
                  <a
                    href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(
                      "Just discovered PLAY402 - decentralized lottery on Base!\n\n" +
                        "💰 $1 USDC entry\n" +
                        "🏆 Massive jackpot prizes\n" +
                        "⚡ Instant results\n" +
                        "🔐 100% on-chain\n\n" +
                        "Try your luck at https://play402.fun/\n\n" +
                        "#PLAY402 #Web3 #DeFi\n\n" +
                        "@play402fun"
                    )}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-3 bg-white hover:bg-gray-100 text-black text-base font-semibold py-3 px-8 rounded-full transition-all transform hover:scale-105"
                  >
                    <svg
                      className="w-5 h-5"
                      fill="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                    </svg>
                    <span>Share on X</span>
                  </a>
                </div>
              </div>
            </div>

            {/* How It Works */}
            {/* <div className="max-w-5xl mx-auto mb-24">
              <div className="text-center mb-12">
                <div className="text-indigo-400 text-sm font-medium uppercase tracking-wider mb-3">
                  Get Started
                </div>
                <h2 className="text-4xl md:text-5xl font-bold text-white mb-4">
                  How It Works
                </h2>
                <p className="text-gray-400 text-lg max-w-2xl mx-auto">
                  Four simple steps to start playing and winning
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {[
                  {
                    step: "1",
                    title: "Connect Wallet",
                    desc: "Link your Web3 wallet with USDC balance",
                    icon: (
                      <svg
                        className="w-6 h-6"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
                        />
                      </svg>
                    ),
                  },
                  {
                    step: "2",
                    title: "Pay $1 USDC",
                    desc: "Fixed entry price with no hidden fees",
                    icon: (
                      <svg
                        className="w-6 h-6"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"
                        />
                      </svg>
                    ),
                  },
                  {
                    step: "3",
                    title: "Enter Draw",
                    desc: "Get 100 tokens + 2% chance at jackpot instantly",
                    icon: (
                      <svg
                        className="w-6 h-6"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M14.828 14.828a4 4 0 01-5.656 0M9 10h1.01M15 10h1.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                        />
                      </svg>
                    ),
                  },
                  {
                    step: "4",
                    title: "Receive Rewards",
                    desc: "Tokens and prizes delivered to your wallet instantly",
                    icon: (
                      <svg
                        className="w-6 h-6"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z"
                        />
                      </svg>
                    ),
                  },
                ].map((item) => (
                  <div
                    key={item.step}
                    className="relative bg-linear-to-br from-slate-800/50 to-slate-900/50 backdrop-blur-sm border border-slate-700/50 rounded-xl p-6 hover:border-indigo-500/50 transition-all group"
                  >
                    <div className="flex items-start gap-4">
                      <div className="w-12 h-12 bg-indigo-500/20 rounded-lg flex items-center justify-center shrink-0 text-indigo-400 font-bold text-xl group-hover:bg-indigo-500/30 transition-all">
                        {item.step}
                      </div>

                      <div className="flex-1">
                        <div className="flex items-center gap-3 mb-2">
                          <div className="text-indigo-400">{item.icon}</div>
                          <h3 className="font-bold text-white text-lg">
                            {item.title}
                          </h3>
                        </div>
                        <p className="text-gray-400 text-sm">{item.desc}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div> */}

            {/* Final CTA Section */}
            <div className="text-center mt-16 mb-12 max-w-3xl mx-auto">
              <div className="mb-8">
                <h2 className="text-3xl md:text-4xl font-bold text-white mb-4">
                  Ready to Play?
                </h2>
                <p className="text-gray-400 text-lg">
                  Join the decentralized lottery. Start with just $1 USDC.
                </p>
              </div>

              <Link
                href="/lucky-draw"
                className="inline-flex items-center gap-3 bg-indigo-600 hover:bg-indigo-700 text-white text-xl font-semibold py-6 px-12 rounded-full transition-all transform hover:scale-105 shadow-lg hover:shadow-indigo-500/50 mb-8"
              >
                <span>Enter Now</span>
                <svg
                  className="w-6 h-6"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M13 7l5 5m0 0l-5 5m5-5H6"
                  />
                </svg>
              </Link>

              <div className="flex flex-wrap justify-center gap-6 text-gray-400 text-sm">
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4 text-green-500"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  Instant Withdrawal
                </span>
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4 text-green-500"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  No Registration
                </span>
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4 text-green-500"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  100% On-Chain
                </span>
                <span className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4 text-green-500"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                      clipRule="evenodd"
                    />
                  </svg>
                  Provably Fair
                </span>
              </div>
            </div>
          </div>
        </main>

        {/* Footer */}
        <footer className="relative z-10 border-t border-white/10 py-8 px-4">
          <div className="max-w-6xl mx-auto">
            <div className="flex flex-col md:flex-row items-center justify-between gap-4">
              {/* Logo and Copyright */}
              <div className="flex items-center gap-3">
                <Image
                  src="/Play402logo.png"
                  alt="Play402 Logo"
                  width={40}
                  height={40}
                  className="w-10 h-10 object-contain"
                />
                <span className="text-gray-400 text-sm">
                  © 2025 PLAY402. All rights reserved.
                </span>
              </div>

              {/* Social Links */}
              <div className="flex items-center gap-6">
                <a
                  href="https://x.com/play402fun"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 text-gray-400 hover:text-white transition-colors"
                >
                  <svg
                    className="w-5 h-5"
                    fill="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                  </svg>
                  <span className="text-sm font-medium">@play402fun</span>
                </a>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}

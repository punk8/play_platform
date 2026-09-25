import type { Metadata } from "next";
import DemoSite from "@/components/demo/demo-site";

export const metadata: Metadata = {
  title: "PLAY402 — A little play. A new possibility.",
  description: "Explore the PLAY402 interactive demo. Daily draws, player leaderboards and personal activity. Simulated credits only; no wallet or real payments.",
  robots: { index: false, follow: false },
  openGraph: { title: "PLAY402 — Interactive demo", description: "Simulated play. No real funds or on-chain transactions." },
  twitter: { title: "PLAY402 — Interactive demo", description: "Simulated play. No real funds or on-chain transactions." },
  other: { "fc:miniapp": "", "fc:frame": "" },
};

export default function HomePage() {
  return <DemoSite />;
}

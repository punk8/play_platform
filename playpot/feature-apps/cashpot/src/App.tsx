import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  CircleHelp,
  Clock3,
  ExternalLink,
  Info,
  LayoutDashboard,
  Layers3,
  Menu,
  Search,
  ScanSearch,
  Database,
  ShieldCheck,
  Wallet,
  Waves,
  X,
} from "lucide-react";
import { Brand } from "./components/Brand";
import { Chart, CHART_PERIODS } from "./components/Chart";
import { Modal } from "./components/Modal";
import { PoolResearchPage } from "./screens/PoolResearch";
import { LocalVaultPage } from "./screens/LocalVault";
import { CashPotPage } from "./screens/CashPot";
import {
  DEMO_VAULTS,
  validateDepositInput,
  type Vault,
  type WalletSession,
} from "./domain";
import {
  createReadOnlyEip1193Adapter,
  getFundingRoutes,
  type Eip1193Provider,
  type ReadOnlyWalletAdapter,
} from "./adapters";

type Route =
  | "cash-pot"
  | "overview"
  | "vaults"
  | "portfolio"
  | "activity"
  | "learn"
  | "research"
  | "local";
type Dialog =
  | { type: "wallet" }
  | { type: "funds" }
  | { type: "deposit" | "withdraw"; vault: Vault }
  | null;
const money = (n: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(n);
const navItems: { id: Route; label: string; icon: typeof Wallet }[] = [
  { id: "cash-pot", label: "Cash Pot", icon: Wallet },
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "vaults", label: "Explore vaults", icon: Layers3 },
  { id: "portfolio", label: "Portfolio", icon: Wallet },
  { id: "activity", label: "Activity", icon: Clock3 },
  { id: "research", label: "Pool research", icon: ScanSearch },
  { id: "local", label: "Local vault", icon: Database },
];
const sampleHistory = [
  100, 100.5, 100.2, 101.1, 100.7, 100.9, 102.4, 101.8, 102.1, 101.6, 103.2,
  103.8, 103.1, 103.7, 103.3, 103.9, 104.3, 103.6, 104.1, 104.8, 105.2, 104.7,
  105.6, 105.2, 105.8, 106.3, 105.9, 106.5, 106.1, 106.8, 107.2,
];
function provider(): Eip1193Provider | undefined {
  return (window as Window & { ethereum?: Eip1193Provider }).ethereum;
}
function pairLabel(vault: Vault) {
  return vault.assets.map((asset) => asset.symbol).join(" / ");
}
function addressLabel(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
function readHash(): { route: Route; vault: string | null } {
  const [part, id] = window.location.hash.slice(1).split("/");
  if (part === "vault") return { route: "vaults", vault: id ?? null };
  return {
    route: [
      "cash-pot",
      "overview",
      "vaults",
      "portfolio",
      "activity",
      "learn",
      "research",
      "local",
    ].includes(part)
      ? (part as Route)
      : "cash-pot",
    vault: null,
  };
}

export function App() {
  const [location, setLocation] = useState(readHash);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const walletAdapter = useRef<ReadOnlyWalletAdapter | null>(null);
  const walletCleanup = useRef<(() => void) | null>(null);
  const walletRevision = useRef(0);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("All vaults");
  useEffect(() => {
    const change = () => {
      setLocation(readHash());
      setMobileNav(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(
    () => () => {
      walletRevision.current++;
      walletCleanup.current?.();
    },
    [],
  );
  useEffect(() => {
    if (!mobileNav) return;
    const nav = document.querySelector<HTMLElement>(".sidebar");
    const trigger = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    nav?.querySelector<HTMLElement>(".mobile-close")?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileNav(false);
      }
      if (event.key !== "Tab" || !nav) return;
      const focusable = Array.from(
        nav.querySelectorAll<HTMLElement>("a[href],button:not([disabled])"),
      ).filter((element) => element.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", keydown);
      trigger?.focus();
    };
  }, [mobileNav]);
  const applySession = (session: WalletSession) => {
    setAddress(session.account);
    setChainId(session.chainId);
  };
  const disconnect = () => {
    walletRevision.current++;
    walletCleanup.current?.();
    walletCleanup.current = null;
    walletAdapter.current = null;
    setAddress(null);
    setChainId(null);
    setWalletBusy(false);
    setWalletError(null);
    setDialog(null);
  };
  const connect = async () => {
    const ethereum = provider();
    setWalletError(null);
    if (!ethereum) {
      setWalletError(
        "No browser wallet found. Open this app in a wallet browser, or install an Ethereum-compatible browser wallet.",
      );
      return;
    }
    if (walletBusy) return;
    setWalletBusy(true);
    const requestRevision = ++walletRevision.current;
    const adapter = createReadOnlyEip1193Adapter(ethereum);
    try {
      const session = await adapter.requestConnection();
      if (requestRevision !== walletRevision.current) return;
      if (!session.account) {
        setWalletError(
          "No account was shared. Choose an account in your wallet to continue.",
        );
        return;
      }
      walletCleanup.current?.();
      walletAdapter.current = adapter;
      walletCleanup.current = adapter.subscribe(applySession, (error) =>
        setWalletError(error.message),
      );
      applySession(session);
      setDialog(null);
    } catch (error) {
      if (requestRevision === walletRevision.current)
        setWalletError(
          error instanceof Error
            ? error.message
            : "Could not connect. Check your wallet and try again.",
        );
    } finally {
      if (requestRevision === walletRevision.current) setWalletBusy(false);
    }
  };
  const go = (route: Route) => {
    window.location.hash = route;
    setMobileNav(false);
  };
  const openVault = (vault: Vault) => {
    window.location.hash = `vault/${vault.id}`;
  };
  const activeVault = location.vault
    ? DEMO_VAULTS.find((v) => v.id === location.vault)
    : undefined;
  const filtered = useMemo(
    () =>
      DEMO_VAULTS.filter(
        (v) =>
          `${v.name} ${pairLabel(v)} ${v.assets.map((a) => a.symbol).join(" ")}`
            .toLowerCase()
            .includes(query.toLowerCase()) &&
          (category === "All vaults" ||
            (category === "Stock tokens"
              ? v.assets.some((a) => a.kind === "stock-token")
              : v.assets.some((a) => a.kind === "native"))),
      ),
    [query, category],
  );
  return (
    <div className="app-shell">
      <a
        href="#main"
        className="skip-link"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to content
      </a>
      <aside className={`sidebar ${mobileNav ? "sidebar-open" : ""}`}>
        <a className="brand-link" href="#overview" aria-label="Playpot home">
          <Brand />
        </a>
        <button
          className="mobile-close icon-button"
          aria-label="Close navigation"
          onClick={() => setMobileNav(false)}
        >
          <X />
        </button>
        <div className="sidebar-label">YOUR WORKSPACE</div>
        <nav aria-label="Main navigation">
          {navItems.map(({ id, label, icon: Icon }) => (
            <a
              key={id}
              href={`#${id}`}
              onClick={() => setMobileNav(false)}
              className={`nav-item ${location.route === id ? "active" : ""}`}
              aria-current={location.route === id ? "page" : undefined}
            >
              <Icon size={19} strokeWidth={1.7} />
              {label}
              {id === "vaults" && <span className="nav-count">03</span>}
            </a>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-note">
            <span className="eyebrow">A LITTLE KNOW-HOW</span>
            <p>
              Meet your capital’s
              <br />
              <em>next chapter.</em>
            </p>
            <a href="#learn">
              How vaults work <ArrowUpRight size={16} />
            </a>
          </div>
          <a
            className={`nav-item ${location.route === "learn" ? "active" : ""}`}
            href="#learn"
          >
            <CircleHelp size={19} />
            Learn & resources
          </a>
          <a
            className="ecosystem-link"
            href="/apps"
          >
            The Playpot ecosystem <ArrowUpRight size={14} />
          </a>
          <span className="version">PLAYPOT ALM · PRELAUNCH</span>
        </div>
      </aside>
      {mobileNav && (
        <button
          className="nav-scrim"
          aria-label="Close navigation"
          onClick={() => setMobileNav(false)}
        />
      )}
      <div className="workspace" inert={mobileNav}>
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="mobile-menu icon-button"
              aria-label="Open navigation"
              aria-expanded={mobileNav}
              onClick={() => setMobileNav(true)}
            >
              <Menu />
            </button>
            <span className="app-name">Liquidity, with intention.</span>
            <span className="topbar-divider" />
            <span className="network-label">
              <span className="status-dot" />
              {location.route === "local" || location.route === "cash-pot"
                ? "Local development"
                : "Robinhood Chain"}{" "}
              <span className="muted">
                /{" "}
                {location.route === "research"
                  ? "Research"
                  : location.route === "cash-pot"
                    ? "Owner position"
                    : location.route === "local"
                      ? "Read only"
                      : "Preview"}
              </span>
            </span>
          </div>
          <button
            className="wallet-button"
            onClick={() => {
              setWalletError(null);
              setDialog({ type: "wallet" });
            }}
          >
            <Wallet size={16} />
            <span>{address ? addressLabel(address) : "Connect wallet"}</span>
          </button>
        </header>
        <main
          id="main"
          className={location.vault ? "has-vault" : undefined}
          tabIndex={-1}
        >
          <div className="preview-banner">
            <span>
              <Info size={15} />
              {location.route === "cash-pot" ? (
                <>
                  <strong>Cash Pot · local experiment.</strong> Current
                  owner-position contracts. Live asset execution and existing
                  NFT management are unavailable.
                </>
              ) : location.route === "research" ? (
                <>
                  <strong>External pool research.</strong> Read-only
                  observations. Asset admission is unresolved and execution is
                  disabled.
                </>
              ) : location.route === "local" ? (
                <>
                  <strong>Local development only.</strong> Mock assets and
                  provisional account units. All execution remains disabled.
                </>
              ) : (
                <>
                  <strong>You’re exploring a preview.</strong> Vaults and charts
                  use example data. Deposits are not enabled.
                </>
              )}
            </span>
            <a href="#learn">
              What to know <ArrowUpRight size={13} />
            </a>
          </div>
          {activeVault ? (
            <VaultDetail
              vault={activeVault}
              onBack={() => go("vaults")}
              onAction={(type) => setDialog({ type, vault: activeVault })}
            />
          ) : location.vault ? (
            <div className="empty-state">
              <Layers3 />
              <h1>Vault not found</h1>
              <p>This vault is not in the current catalog.</p>
              <button className="button primary" onClick={() => go("vaults")}>
                Explore vaults
              </button>
            </div>
          ) : (
            <>
              {location.route === "overview" && (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">THE NEXT CHAPTER</div>
                      <h1>
                        Your capital. <em>More possibility.</em>
                      </h1>
                      <p>
                        Explore automated liquidity for a world of onchain
                        assets.
                      </p>
                    </div>
                    <button
                      className="button primary"
                      onClick={() => setDialog({ type: "funds" })}
                    >
                      <span className="plus">+</span>Preview deposit
                    </button>
                  </div>
                  <div className="overview-grid">
                    <PerformancePanel />
                    <AccountPanel
                      address={address}
                      onConnect={() => setDialog({ type: "wallet" })}
                      onPortfolio={() => {
                        setDemo(true);
                        go("portfolio");
                      }}
                    />
                  </div>
                  <div className="section-heading">
                    <div>
                      <h2>Put your perspective to work</h2>
                      <p>Different assets. A strategy you can see inside.</p>
                    </div>
                    <a href="#vaults">
                      Explore all vaults <ArrowRight size={16} />
                    </a>
                  </div>
                  <div className="vault-grid">
                    {DEMO_VAULTS.map((vault, index) => (
                      <VaultCard
                        key={vault.id}
                        vault={vault}
                        index={index}
                        onClick={() => openVault(vault)}
                      />
                    ))}
                  </div>
                  <div className="how-strip">
                    <div className="how-icon">
                      <Waves size={26} />
                    </div>
                    <div>
                      <h3>Less managing. More understanding.</h3>
                      <p>
                        See how your assets provide liquidity, where fees come
                        from, and what can change.
                      </p>
                    </div>
                    <a href="#learn">
                      Get to know vaults <ArrowUpRight size={16} />
                    </a>
                  </div>
                </>
              )}
              {location.route === "vaults" && (
                <>
                  <PageHeading
                    eyebrow="FIND YOUR STRATEGY"
                    title="A little capital. A world of assets."
                    description="Explore each vault’s exposure, mechanics, and risks before you decide."
                  />
                  <div className="catalog-toolbar">
                    <div className="filter-group" aria-label="Filter vaults">
                      {["All vaults", "Stock tokens", "Crypto"].map((c) => (
                        <button
                          key={c}
                          className={category === c ? "selected" : ""}
                          aria-pressed={category === c}
                          onClick={() => setCategory(c)}
                        >
                          {c}
                        </button>
                      ))}
                    </div>
                    <label className="search">
                      <Search size={17} />
                      <input
                        aria-label="Search vaults"
                        placeholder="Search assets or vaults"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="vault-grid">
                    {filtered.map((vault, index) => (
                      <VaultCard
                        key={vault.id}
                        vault={vault}
                        index={index}
                        onClick={() => openVault(vault)}
                      />
                    ))}
                  </div>
                  {filtered.length === 0 && (
                    <div className="empty-state">
                      <Search />
                      <h2>No matching vaults</h2>
                      <p>Try a different asset or reset your filters.</p>
                      <button
                        className="button secondary"
                        onClick={() => {
                          setQuery("");
                          setCategory("All vaults");
                        }}
                      >
                        Reset filters
                      </button>
                    </div>
                  )}
                  <div className="notice">
                    <ShieldCheck size={21} />
                    <p>
                      <strong>Understand the exposure.</strong> A liquidity
                      position holds a changing mix of two assets. It is not the
                      same as holding a fixed number of stock shares.
                    </p>
                  </div>
                </>
              )}
              {location.route === "portfolio" && (
                <PortfolioPage
                  demo={demo}
                  setDemo={setDemo}
                  address={address}
                  onConnect={() => setDialog({ type: "wallet" })}
                  onVault={openVault}
                  onWithdraw={(vault) => setDialog({ type: "withdraw", vault })}
                />
              )}
              {location.route === "activity" && (
                <ActivityPage demo={demo} setDemo={setDemo} />
              )}
              {location.route === "learn" && <LearnPage />}
              {location.route === "cash-pot" && (
                <CashPotPage
                  session={{
                    account: address as WalletSession["account"],
                    chainId,
                  }}
                  provider={provider()}
                />
              )}
              {location.route === "research" && <PoolResearchPage />}
              {location.route === "local" && (
                <LocalVaultPage connectedAddress={address} />
              )}
            </>
          )}
          <footer className="footer">
            <span>Made for a larger possibility.</span>
            <span>
              Prelaunch software. Capital at risk.{" "}
              <a href="#learn">
                Read the risks <ArrowUpRight size={12} />
              </a>
            </span>
          </footer>
        </main>
      </div>
      {dialog?.type === "wallet" && (
        <Modal
          title={address ? "Your wallet" : "Connect your wallet"}
          onClose={() => setDialog(null)}
        >
          <div className="modal-symbol">
            <Wallet size={30} />
          </div>
          <p className="modal-lead">
            {address
              ? "Your public wallet account is connected."
              : "Your account starts with you."}
          </p>
          <p className="muted">
            Connecting shares your public account and network without a
            signature. The Cash Pot tab can request an exact transaction only
            after a separate local review on chain 31337.
          </p>
          {address ? (
            <>
              <dl className="detail-list">
                <div>
                  <dt>Wallet address</dt>
                  <dd className="break-address">{address}</dd>
                </div>
                <div>
                  <dt>Wallet chain ID</dt>
                  <dd>{chainId ?? "Unknown"}</dd>
                </div>
                <div>
                  <dt>Vault connections</dt>
                  <dd>Not configured</dd>
                </div>
              </dl>
              <button className="button secondary full" onClick={disconnect}>
                Disconnect this app
              </button>
            </>
          ) : (
            <button
              className="button primary full"
              disabled={walletBusy}
              onClick={() => void connect()}
            >
              <Wallet size={18} />
              {walletBusy ? "Check your wallet…" : "Connect browser wallet"}
              <ArrowRight size={17} />
            </button>
          )}
          {walletError && (
            <p role="alert" className="inline-error">
              {walletError}
            </p>
          )}
          <div className="notice compact">
            <Info size={17} />
            <p>
              Live balances are unavailable until a verified deployment is
              connected. Example data stays separate from your wallet.
            </p>
          </div>
        </Modal>
      )}
      {dialog?.type === "funds" && (
        <Modal title="Choose a vault" onClose={() => setDialog(null)}>
          <p className="muted">
            Select the strategy for your wallet deposit. Each vault has a
            separate asset mandate.
          </p>
          {DEMO_VAULTS.map((vault) => (
            <button
              className="funding-option"
              key={vault.id}
              onClick={() => setDialog({ type: "deposit", vault })}
            >
              <AssetMark vault={vault} small />
              <span>
                <strong>{pairLabel(vault)}</strong>
                <small>{vault.name}</small>
              </span>
              <ArrowRight size={20} />
            </button>
          ))}
          <div className="notice compact">
            <Info size={17} />
            <p>
              Preview only. A live deposit needs a verified vault and quote. A
              token approval may be required before the deposit transaction.
            </p>
          </div>
        </Modal>
      )}
      {(dialog?.type === "deposit" || dialog?.type === "withdraw") && (
        <TransactionDialog
          key={`${dialog.type}-${dialog.vault.id}`}
          mode={dialog.type}
          vault={dialog.vault}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
function PageHeading({
  eyebrow,
  title,
  description,
}: {
  eyebrow: string;
  title: string;
  description: string;
}) {
  return (
    <div className="page-heading">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
    </div>
  );
}
function AssetMark({
  vault,
  small = false,
}: {
  vault: Vault;
  small?: boolean;
}) {
  const symbol = vault.assets[0].symbol.toUpperCase();
  return (
    <span
      className={`asset-mark ${small ? "small" : ""} ${symbol.includes("NVDA") ? "nvidia" : symbol.includes("ETH") ? "ethereum" : "spy"}`}
    >
      {symbol.includes("NVDA") ? (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M3 12c5-7 13-7 18 0-5 7-13 7-18 0Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <path
            d="M7 12c3-4 8-4 11 0-3 4-8 4-11 0Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <circle cx="12" cy="12" r="2" fill="currentColor" />
        </svg>
      ) : symbol.includes("ETH") ? (
        "Ξ"
      ) : (
        <span className="spy-bars">
          <i />
          <i />
          <i />
          <i />
        </span>
      )}
    </span>
  );
}
function PerformancePanel() {
  const [period, setPeriod] = useState<(typeof CHART_PERIODS)[number]>("1M");
  const [showExplanation, setShowExplanation] = useState(false);
  const periodIndex = CHART_PERIODS.indexOf(period);
  const values = sampleHistory.map(
    (v, i) =>
      100 +
      (v - 100) * (0.55 + periodIndex * 0.45) +
      Math.sin(i * (periodIndex + 1)) * 0.6,
  );
  return (
    <section className="performance-panel">
      <div className="panel-top">
        <span className="eyebrow">A LOOK INSIDE A VAULT</span>
        <span className="tag example-tag">ILLUSTRATIVE</span>
      </div>
      <div className="performance-title">
        <h2>Capital, continuously in play.</h2>
        <button
          className="info-button"
          aria-label="About illustrative performance"
          aria-expanded={showExplanation}
          onClick={() => setShowExplanation(!showExplanation)}
        >
          <Info size={16} />
        </button>
      </div>
      <p className="muted">
        An example of how a liquidity position can evolve.
      </p>
      {showExplanation && (
        <div className="chart-explanation" role="status">
          This synthetic series explains the interface. It is not real
          performance, a backtest, or an estimate of future returns.
        </div>
      )}
      <div className="chart-value">
        <span>100.00</span>
        <span className="unit">starting value index</span>
      </div>
      <Chart values={values} />
      <div className="chart-bottom">
        <div className="chart-periods" aria-label="Illustrative chart period">
          {CHART_PERIODS.map((p) => (
            <button
              key={p}
              aria-pressed={period === p}
              onClick={() => setPeriod(p)}
            >
              {p}
            </button>
          ))}
        </div>
        <span className="chart-footnote">
          Synthetic values · not a forecast
        </span>
      </div>
    </section>
  );
}
function AccountPanel({
  address,
  onConnect,
  onPortfolio,
}: {
  address: string | null;
  onConnect: () => void;
  onPortfolio: () => void;
}) {
  return (
    <section className="account-panel">
      <div className="panel-top">
        <span className="eyebrow">YOUR PLAYPOT ACCOUNT</span>
        <Wallet size={19} />
      </div>
      <div className="account-orbit" aria-hidden="true">
        <span className="orbit orbit-one" />
        <span className="orbit orbit-two" />
        <span className="orbit orbit-three" />
        <div className="orbit-logo">
          <Brand compact />
        </div>
        <span className="orbit-spark spark-one">+</span>
        <span className="orbit-spark spark-two">✦</span>
      </div>
      <h2>
        {address ? "Your next chapter." : "One account.\nYour next chapter."}
      </h2>
      <p>
        {address
          ? "Your wallet is connected. Verified vaults and live balances are coming next."
          : "Bring your wallet. Discover vaults. Keep a clear view of your capital."}
      </p>
      <button className="button lime full" onClick={onConnect}>
        {address ? "View wallet" : "Connect wallet"}
        <ArrowRight size={17} />
      </button>
      <button className="text-button account-demo" onClick={onPortfolio}>
        Explore an example portfolio <ArrowUpRight size={13} />
      </button>
      <div className="account-bottom">
        <ShieldCheck size={13} />
        Your wallet. Your decision.
      </div>
    </section>
  );
}
function VaultCard({
  vault,
  onClick,
}: {
  vault: Vault;
  index: number;
  onClick: () => void;
}) {
  const stock = vault.assets[0].symbol;
  return (
    <button
      className="vault-card"
      onClick={onClick}
      aria-label={`Explore ${pairLabel(vault)} vault`}
    >
      <div className="vault-card-head">
        <AssetMark vault={vault} />
        <span className="tag">
          {vault.assets.some((a) => a.kind === "stock-token")
            ? "STOCK TOKEN"
            : "CRYPTO"}
        </span>
        <ArrowUpRight className="vault-arrow" size={19} />
      </div>
      <h3>
        {stock}
        <span> / {vault.assets[1].symbol}</span>
      </h3>
      <p>{vault.name}</p>
      <p className="vault-manager">
        Managed by {vault.manager.name} · {vault.manager.status}
      </p>
      <div className="vault-mini-chart">
        <Chart compact values={vault.metrics.history} />
      </div>
      <div className="vault-stats">
        <div>
          <span>Strategy</span>
          <strong>Automated liquidity</strong>
        </div>
        <div>
          <span>Availability</span>
          <strong className="preview-label">
            <span />
            Preview
          </strong>
        </div>
      </div>
      <div className="vault-card-foot">
        <span>Variable exposure · capital at risk</span>
        <span>
          View vault <ArrowRight size={13} />
        </span>
      </div>
    </button>
  );
}
function VaultDetail({
  vault,
  onBack,
  onAction,
}: {
  vault: Vault;
  onBack: () => void;
  onAction: (type: "deposit" | "withdraw") => void;
}) {
  const [tab, setTab] = useState("Overview");
  return (
    <>
      <button className="back-button" onClick={onBack}>
        <ChevronLeft size={17} />
        All vaults
      </button>
      <div className="detail-heading">
        <AssetMark vault={vault} />
        <div>
          <div className="eyebrow">ILLUSTRATIVE VAULT</div>
          <h1>{pairLabel(vault)}</h1>
          <p>{vault.name}</p>
        </div>
        <span className="tag">PREVIEW</span>
      </div>
      <section
        className="mandate-summary"
        aria-label="Vault mandate and exit terms"
      >
        <div>
          <span>Asset mandate</span>
          <strong>{pairLabel(vault)}</strong>
          <small>This pair only. No cross-vault pooling.</small>
        </div>
        <div>
          <span>Current asset mix</span>
          <strong>Variable exposure</strong>
          <small>Live allocation is not available.</small>
        </div>
        <div>
          <span>Exit model</span>
          <strong>Not configured</strong>
          <small>Timing and outputs require verification.</small>
        </div>
      </section>
      <div className="detail-grid">
        <div>
          <div className="detail-tabs" aria-label="Vault information">
            {["Overview", "Strategy", "Risks & fees"].map((t) => (
              <button
                aria-pressed={t === tab}
                key={t}
                onClick={() => setTab(t)}
              >
                {t}
              </button>
            ))}
          </div>
          {tab === "Overview" && (
            <>
              <section className="detail-section">
                <h2>A clear view of your exposure.</h2>
                <p>{vault.description}</p>
                <Chart
                  values={
                    vault.metrics.history.length > 1
                      ? vault.metrics.history
                      : sampleHistory
                  }
                />
                <div className="chart-disclaimer">
                  Illustrative data. Not a backtest or forecast.
                </div>
                <div className="metric-row">
                  <div>
                    <span>Total value locked</span>
                    <strong>—</strong>
                    <small>No live deployment</small>
                  </div>
                  <div>
                    <span>Fee income</span>
                    <strong>—</strong>
                    <small>No verified history</small>
                  </div>
                  <div>
                    <span>Reference market</span>
                    <strong className="small-metric">Unverified</strong>
                    <small>Session feed pending</small>
                  </div>
                </div>
              </section>
              <section className="detail-section">
                <h2>Two assets. One liquidity position.</h2>
                <p>
                  Your vault position represents a changing mix of{" "}
                  {vault.assets.map((a) => a.symbol).join(" and ")}. The mix
                  moves as the pool trades and the strategy rebalances.
                </p>
                <div className="allocation-bar">
                  <span />
                  <span />
                </div>
                <div className="allocation-labels">
                  <span>
                    <i />
                    {vault.assets[0].symbol}
                  </span>
                  <span>
                    <i />
                    {vault.assets[1].symbol}
                  </span>
                </div>
                <small className="muted">
                  Pair illustration only. Live allocation and stock-equivalent
                  units are not available.
                </small>
              </section>
            </>
          )}
          {tab === "Strategy" && (
            <section className="detail-section">
              <h2>Liquidity, managed within a plan.</h2>
              <p>{vault.strategy.description}</p>
              <div className="step">
                <span>01</span>
                <div>
                  <h3>Choose your exposure</h3>
                  <p>
                    Each vault has its own asset pair and strategy. A single
                    account does not combine every vault into one pool.
                  </p>
                </div>
              </div>
              <div className="step">
                <span>02</span>
                <div>
                  <h3>Provide market liquidity</h3>
                  <p>
                    Assets may be placed into configured liquidity ranges. Swaps
                    generate fees when liquidity is used; fees are variable.
                  </p>
                </div>
              </div>
              <div className="step">
                <span>03</span>
                <div>
                  <h3>Track the whole position</h3>
                  <p>
                    Monitor changing asset balances, fees, and value.
                    Withdrawals depend on the final vault implementation and
                    market conditions.
                  </p>
                </div>
              </div>
              <dl className="detail-list">
                <div>
                  <dt>Curator / manager</dt>
                  <dd>
                    {vault.manager.name} · {vault.manager.status}
                  </dd>
                </div>
                <div>
                  <dt>Asset mandate</dt>
                  <dd>{pairLabel(vault)} only</dd>
                </div>
                <div>
                  <dt>Manager permissions</dt>
                  <dd>Awaiting verification</dd>
                </div>
                <div>
                  <dt>Mandate changes</dt>
                  <dd>Policy not configured</dd>
                </div>
                <div>
                  <dt>Withdrawal model</dt>
                  <dd>Pending configuration</dd>
                </div>
              </dl>
              <details className="technical-details">
                <summary>
                  Contracts & verification <ChevronDown size={16} />
                </summary>
                <dl className="detail-list">
                  <div>
                    <dt>Contract address</dt>
                    <dd>Not deployed</dd>
                  </div>
                  <div>
                    <dt>Asset issuer / addresses</dt>
                    <dd>Not verified</dd>
                  </div>
                  <div>
                    <dt>Target network</dt>
                    <dd>Robinhood Chain</dd>
                  </div>
                  <div>
                    <dt>Pool / adapter version</dt>
                    <dd>Not admitted</dd>
                  </div>
                  <div>
                    <dt>Security review</dt>
                    <dd>No deployment audit</dd>
                  </div>
                </dl>
              </details>
              <div className="notice">
                <Info size={20} />
                <p>
                  Existing Uniswap v4 pools are the first integration target.
                  Exact pool identity, manager permissions, and exit rules
                  require verification.
                </p>
              </div>
            </section>
          )}
          {tab === "Risks & fees" && (
            <section className="detail-section">
              <h2>Know what can change.</h2>
              <div className="risk-item">
                <h3>Price movement & inventory</h3>
                <p>
                  The vault’s asset mix changes. Your position can lose value or
                  underperform holding the two assets separately.
                </p>
              </div>
              <div className="risk-item">
                <h3>Smart contracts & execution</h3>
                <p>
                  Contract defects, oracle failures, rebalancing costs, and
                  network congestion can affect or prevent access to funds.
                </p>
              </div>
              <div className="risk-item">
                <h3>Tokenized asset restrictions</h3>
                <p>
                  Issuer rules, corporate actions, eligibility, and market
                  sessions may constrain transfers or pricing. A token is not
                  necessarily a directly held share.
                </p>
              </div>
              <h3 className="fees-title">Every fee, before you confirm.</h3>
              <dl className="detail-list">
                {[
                  "Management fee",
                  "Performance fee",
                  "Deposit fee",
                  "Withdrawal fee",
                  "Network cost",
                ].map((f) => (
                  <div key={f}>
                    <dt>{f}</dt>
                    <dd>Not configured</dd>
                  </div>
                ))}
              </dl>
              <p className="muted">
                No fee has been assumed to be zero. Exact amounts must appear in
                a live quote before any transaction can be submitted.
              </p>
            </section>
          )}
        </div>
        <aside className="vault-action-panel">
          <span className="eyebrow">MAKE YOUR NEXT MOVE</span>
          <h2>Start with understanding.</h2>
          <p>Explore the deposit flow before a vault goes live.</p>
          <dl className="detail-list">
            <div>
              <dt>Verified input routes</dt>
              <dd>Not yet available</dd>
            </div>
            <div>
              <dt>Minimum deposit</dt>
              <dd>Not configured</dd>
            </div>
            <div>
              <dt>Withdrawals</dt>
              <dd>Rules pending</dd>
            </div>
          </dl>
          <button
            className="button primary full"
            onClick={() => onAction("deposit")}
          >
            Preview deposit <ArrowRight size={17} />
          </button>
          <button
            className="button secondary full"
            onClick={() => onAction("withdraw")}
          >
            Preview withdrawal
          </button>
          <div className="notice compact">
            <Info size={16} />
            <p>
              Price unavailable. Deposits disabled until this vault is verified.
            </p>
          </div>
          <span className="action-footnote">No assets move in preview.</span>
        </aside>
      </div>
      <div className="mobile-vault-bar">
        <div>
          <strong>{pairLabel(vault)}</strong>
          <span>Preview · no assets move</span>
        </div>
        <button
          className="button primary"
          aria-label={`Preview deposit into ${pairLabel(vault)}`}
          onClick={() => onAction("deposit")}
        >
          Preview deposit <ArrowRight size={16} />
        </button>
      </div>
    </>
  );
}
function PortfolioPage({
  demo,
  setDemo,
  address,
  onConnect,
  onVault,
  onWithdraw,
}: {
  demo: boolean;
  setDemo: (value: boolean) => void;
  address: string | null;
  onConnect: () => void;
  onVault: (vault: Vault) => void;
  onWithdraw: (vault: Vault) => void;
}) {
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">THE BIGGER PICTURE</div>
          <h1>Your capital, together.</h1>
          <p>
            One place to follow your positions. Each vault keeps its own
            strategy.
          </p>
        </div>
        <button className="button secondary" onClick={() => setDemo(!demo)}>
          {demo ? "Exit example portfolio" : "View example portfolio"}
        </button>
      </div>
      {demo ? (
        <>
          <div className="demo-notice">
            <Info size={17} />
            <strong>Example portfolio</strong>
            <span>
              These positions are fictional and are not connected to your
              wallet.
            </span>
          </div>
          <div className="portfolio-summary">
            <div>
              <span className="eyebrow">EXAMPLE POSITION VALUE</span>
              <div className="portfolio-total">
                $10,000<span>.00</span>
              </div>
              <p className="muted">
                Illustrative allocation · no return implied
              </p>
            </div>
            <div className="portfolio-composition">
              <div style={{ width: "60%" }} />
              <div style={{ width: "40%" }} />
            </div>
          </div>
          <section className="positions">
            <div className="section-heading">
              <h2>Your example positions</h2>
              <span className="muted">2 VAULTS</span>
            </div>
            {DEMO_VAULTS.slice(0, 2).map((v, i) => (
              <div className="position-row" key={v.id}>
                <button className="position-name" onClick={() => onVault(v)}>
                  <AssetMark vault={v} small />
                  <span>
                    <strong>{pairLabel(v)}</strong>
                    <small>Illustrative position</small>
                  </span>
                </button>
                <div>
                  <span>Example value</span>
                  <strong>{money(i === 0 ? 6000 : 4000)}</strong>
                </div>
                <div>
                  <span>Position units</span>
                  <strong>Not a real holding</strong>
                </div>
                <button
                  className="button secondary"
                  onClick={() => onWithdraw(v)}
                >
                  Preview withdrawal
                  <ArrowUpRight size={15} />
                </button>
              </div>
            ))}
          </section>
        </>
      ) : (
        <div className="empty-state portfolio-empty">
          <span className="empty-icon">
            <Wallet size={32} />
          </span>
          <h2>
            {address
              ? "Your wallet is connected."
              : "Your next chapter starts here."}
          </h2>
          <p>
            {address
              ? "Live portfolio data is not available yet. Your real holdings will appear after a verified vault connection is configured."
              : "Connect a wallet to identify your account. Your positions will appear here when live vaults are available."}
          </p>
          <button className="button primary" onClick={onConnect}>
            {address ? "View wallet" : "Connect wallet"}
            <ArrowRight size={16} />
          </button>
          <button className="text-button" onClick={() => setDemo(true)}>
            Take a look at an example portfolio
          </button>
        </div>
      )}
    </>
  );
}
function ActivityPage({
  demo,
  setDemo,
}: {
  demo: boolean;
  setDemo: (value: boolean) => void;
}) {
  const [filter, setFilter] = useState("All activity");
  const events = [
    {
      type: "Deposit",
      vault: pairLabel(DEMO_VAULTS[0]),
      amount: 6000,
      date: "Example event 03",
      icon: ArrowDownLeft,
    },
    {
      type: "Deposit",
      vault: pairLabel(DEMO_VAULTS[1]),
      amount: 4000,
      date: "Example event 02",
      icon: ArrowDownLeft,
    },
    {
      type: "Withdrawal",
      vault: pairLabel(DEMO_VAULTS[0]),
      amount: 1200,
      date: "Example event 01",
      icon: ArrowUpRight,
    },
  ];
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">EVERY STEP, IN VIEW</div>
          <h1>Your activity.</h1>
          <p>A clear record of deposits, withdrawals, and what happens next.</p>
        </div>
        <button className="button secondary" onClick={() => setDemo(!demo)}>
          {demo ? "Exit example activity" : "View example activity"}
        </button>
      </div>
      {demo && (
        <div className="demo-notice">
          <Info size={17} />
          <strong>Example activity</strong>
          <span>Fictional events. No transactions were submitted.</span>
        </div>
      )}
      <div className="filter-group activity-filters">
        {["All activity", "Deposit", "Withdrawal"].map((f) => (
          <button
            key={f}
            aria-pressed={f === filter}
            className={f === filter ? "selected" : ""}
            onClick={() => setFilter(f)}
          >
            {f}
          </button>
        ))}
      </div>
      {demo ? (
        <div className="activity-list">
          {events
            .filter((e) => filter === "All activity" || e.type === filter)
            .map((e) => (
              <div className="activity-row" key={e.date}>
                <span className="activity-icon">
                  <e.icon size={20} />
                </span>
                <div>
                  <strong>{e.type}</strong>
                  <span>{e.vault}</span>
                </div>
                <div className="activity-date">{e.date}</div>
                <div className="activity-amount">
                  <strong>{money(e.amount)}</strong>
                  <span className="example-state">Example only</span>
                </div>
              </div>
            ))}
        </div>
      ) : (
        <div className="empty-state">
          <Clock3 size={34} />
          <h2>No live activity to show.</h2>
          <p>
            Verified transactions will appear here. Exploring a preview doesn’t
            create a transaction.
          </p>
          <button className="button secondary" onClick={() => setDemo(true)}>
            Explore example activity
          </button>
        </div>
      )}
    </>
  );
}
function LearnPage() {
  const items = [
    [
      "Who is Playpot ALM for?",
      "Playpot ALM is being built for external depositors. Access depends on each vault’s admitted assets and issuer-specific eligibility. Deposits remain disabled in this preview.",
    ],
    [
      "How does Playpot participate?",
      "Playpot also plans to provide seed capital and use the protocol as a liquidity provider. No seed amount, special treasury terms, or fee arrangement is confirmed. In a live account, your portfolio represents positions attributed to your wallet; Playpot’s capital is not a balance in your account.",
    ],
    [
      "What does a liquidity vault do?",
      "A vault puts a pair of assets into a liquidity strategy. Traders swap against that liquidity, which can generate fees. Asset prices, pool inventory, rebalancing costs, and fees all affect the value of the position. Income and principal are not guaranteed.",
    ],
    [
      "Who manages the strategies?",
      "Playpot will manage the initial strategies. The platform is designed to support other managers later, but public strategy creation and external management are not enabled in this preview. Each vault’s permitted actions, mandate, and fees must be verified before deposits become available.",
    ],
    [
      "Which assets can I deposit?",
      "Choose a target strategy first. Its verified funding routes will show what you can send: an admitted pair contribution or a supported single asset converted into that strategy. Conversion costs, slippage limits, minimum outputs, and the resulting exposure must be visible before signing. The current preview has no verified input routes; the USD example is not an accepted-token list. Unsupported tokens and bridges are not available.",
    ],
    [
      "Am I holding stock shares?",
      "A vault position represents an accounting claim on vault assets under its contract rules. Those assets may include stock tokens and a quote asset. The mix changes, so a position is not a fixed number of underlying stock shares. Token rights depend on the issuer.",
    ],
    [
      "How do stock-token units work?",
      "Raw token amounts and stock-equivalent units can differ. A verified token registry and price feed must establish the conversion. A price feed that already applies a UI multiplier must not be multiplied again. This preview does not show unverified stock-equivalent balances.",
    ],
    [
      "Are vaults available outside market hours?",
      "Reference exchange hours, token trading sessions, and vault permissions are different states. Off-hours deposits may be paused or restricted by a configured strategy. The app must use authoritative market and contract data; the day of the week alone does not decide availability.",
    ],
    [
      "What are the fees?",
      "Management, performance, deposit, withdrawal, and network fees require confirmed configuration and a current quote. “Not configured” does not mean free. Each fee’s amount, basis, and recipient must be disclosed before confirmation. Playpot’s role as a depositor is separate from any protocol or manager fee entitlement.",
    ],
    [
      "What can I do in this preview?",
      "Explore vault concepts, inspect illustrative charts, review deposit and withdrawal previews, and connect a browser wallet. Cash Pot supports separately reviewed owner transactions only on a verified local chain 31337. Live quotes, swaps, bridges and existing NFT management remain unavailable.",
    ],
    [
      "What must happen before launch?",
      "The supported assets, vault design, account model, deployment addresses, oracle and market policies, fees, security review, and eligibility requirements must be verified. The current app is a functional product baseline, not a live financial product.",
    ],
  ];
  return (
    <>
      <PageHeading
        eyebrow="A LITTLE KNOW-HOW"
        title="Understand what’s in play."
        description="Good decisions start with a clear picture. Here’s how the pieces fit together."
      />
      <div className="learn-hero">
        <div className="eyebrow">THREE THINGS TO KNOW</div>
        <div className="learn-columns">
          <div>
            <span>01</span>
            <h2>Exposure changes.</h2>
            <p>A vault holds a mix of assets, not a fixed stock position.</p>
          </div>
          <div>
            <span>02</span>
            <h2>Fees are variable.</h2>
            <p>
              Trading activity can earn fees. That doesn’t guarantee a profit.
            </p>
          </div>
          <div>
            <span>03</span>
            <h2>You deserve clarity.</h2>
            <p>
              See the strategy, costs, and risks before anything leaves your
              wallet.
            </p>
          </div>
        </div>
      </div>
      <section className="faq">
        {items.map(([title, body]) => (
          <details key={title}>
            <summary>
              {title}
              <ChevronDown size={19} />
            </summary>
            <p>{body}</p>
          </details>
        ))}
      </section>
      <div className="resource-links">
        <a
          href="https://playpot.fun/whitepaper"
          target="_blank"
          rel="noreferrer"
        >
          <span>Read the Playpot whitepaper</span>
          <ExternalLink size={17} />
        </a>
        <a
          href="https://docs.robinhood.com/chain"
          target="_blank"
          rel="noreferrer"
        >
          <span>Explore Robinhood Chain documentation</span>
          <ExternalLink size={17} />
        </a>
      </div>
      <p className="disclosure">
        Playpot is an independent project. Referencing Robinhood Chain, token
        issuers, or Uniswap does not imply affiliation, endorsement, or a
        guarantee. This preview provides product information, not personalized
        investment advice.
      </p>
    </>
  );
}
function TransactionDialog({
  mode,
  vault,
  onClose,
}: {
  mode: "deposit" | "withdraw";
  vault: Vault;
  onClose: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [step, setStep] = useState<"amount" | "review">("amount");
  const raw = amount.trim();
  const validation = validateDepositInput(raw, {
    decimals: 2,
    maximum: 100_000_000_000n,
  });
  const valid = validation.valid;
  const error = raw && !validation.valid ? validation.message : null;
  const deposit = mode === "deposit";
  const actionLabel = deposit ? "deposit" : "withdrawal";
  const funding = getFundingRoutes(vault.id);
  return (
    <Modal
      title={
        step === "review"
          ? `Review ${actionLabel} preview`
          : `Preview ${actionLabel}`
      }
      onClose={onClose}
    >
      <div className="transaction-vault">
        <AssetMark vault={vault} small />
        <span>
          <strong>{pairLabel(vault)}</strong>
          <small>Illustrative vault · no assets move</small>
        </span>
        <span className="tag">PREVIEW</span>
      </div>
      {step === "amount" ? (
        <>
          <p className="muted">
            {deposit
              ? "Choose an input route for your target strategy when verified routes become available. Explore the review below with an example value."
              : "Explore a withdrawal review. Live balances and withdrawal rules are not available yet."}
          </p>
          {deposit && (
            <section
              className="funding-summary"
              aria-label="Funding route availability"
            >
              <div>
                <span>You send</span>
                <strong>
                  {funding.status === "unavailable"
                    ? "No verified input routes"
                    : "Route verification pending"}
                </strong>
                <small>Available inputs depend on the selected strategy.</small>
              </div>
              <ArrowRight size={16} aria-hidden="true" />
              <div>
                <span>Vault holds</span>
                <strong>{pairLabel(vault)}</strong>
                <small>A changing mix, regardless of the input asset.</small>
              </div>
            </section>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (valid) setStep("review");
            }}
          >
            <label className="amount-label" htmlFor="amount">
              {deposit
                ? "Illustrative deposit amount"
                : "Illustrative withdrawal value"}
            </label>
            <div className={`amount-input ${error ? "invalid" : ""}`}>
              <span>$</span>
              <input
                id="amount"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                value={amount}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? "amount-error" : "amount-help"}
                onChange={(e) => setAmount(e.target.value)}
              />
              <span className="amount-unit">USD example</span>
            </div>
            {error ? (
              <p id="amount-error" className="inline-error">
                {error}
              </p>
            ) : (
              <p id="amount-help" className="input-help">
                USD is an example value, not a deposit asset. No executable
                quote is available.
              </p>
            )}
            <div className="amount-presets">
              {["100", "500", "1000"].map((v) => (
                <button type="button" key={v} onClick={() => setAmount(v)}>
                  ${Number(v).toLocaleString("en-US")}
                </button>
              ))}
            </div>
            <p className="preview-risk">
              A live liquidity position has changing asset exposure and can lose
              value. This example does not move funds.
            </p>
            <button
              className="button primary full"
              type="submit"
              disabled={!valid}
            >
              Review preview <ArrowRight size={16} />
            </button>
          </form>
        </>
      ) : (
        <>
          <div className="review-amount">
            <span>EXAMPLE {actionLabel.toUpperCase()}</span>
            <strong>{money(Number(amount))}</strong>
            <small>No transaction will be submitted</small>
          </div>
          <dl className="detail-list review-summary">
            <div>
              <dt>{deposit ? "Vault holds" : "Asset mandate"}</dt>
              <dd>{pairLabel(vault)}</dd>
            </div>
            {deposit && (
              <>
                <div>
                  <dt>You send</dt>
                  <dd>No verified route selected</dd>
                </div>
                <div>
                  <dt>Resulting exposure</dt>
                  <dd>Variable pair allocation</dd>
                </div>
              </>
            )}
            <div>
              <dt>Target network</dt>
              <dd>Robinhood Chain</dd>
            </div>
            <div>
              <dt>Estimated fees</dt>
              <dd>Not configured</dd>
            </div>
          </dl>
          <details className="technical-details">
            <summary>
              Verification details <ChevronDown size={16} />
            </summary>
            <dl className="detail-list">
              {deposit && (
                <>
                  <div>
                    <dt>Conversion costs</dt>
                    <dd>Awaiting a verified route</dd>
                  </div>
                  <div>
                    <dt>Slippage / minimum outputs</dt>
                    <dd>Unavailable until quoted</dd>
                  </div>
                  <div>
                    <dt>Unused input / refunds</dt>
                    <dd>Route terms unavailable</dd>
                  </div>
                </>
              )}
              <div>
                <dt>Output / minimum received</dt>
                <dd>Quote unavailable</dd>
              </div>
              <div>
                <dt>Quote freshness</dt>
                <dd>No live quote</dd>
              </div>
              <div>
                <dt>Spender / destination</dt>
                <dd>No verified contract</dd>
              </div>
              <div>
                <dt>Approval</dt>
                <dd>May require a separate step</dd>
              </div>
              <div>
                <dt>Exit terms</dt>
                <dd>Not configured</dd>
              </div>
            </dl>
          </details>
          <div className="notice compact">
            <Info size={18} />
            <p>
              <strong>
                {deposit ? "Deposits" : "Withdrawals"} are not enabled.
              </strong>{" "}
              A verified deployment, accepted assets, current quote, and
              contract policy are required.
            </p>
          </div>
          <button className="button primary full" disabled>
            {deposit ? "Deposit" : "Withdrawal"} unavailable
          </button>
          <button
            className="button secondary full"
            onClick={() => setStep("amount")}
          >
            Edit example amount
          </button>
        </>
      )}
      <div className="transaction-footer">
        <ShieldCheck size={14} />
        No approval or wallet signature requested.
      </div>
    </Modal>
  );
}

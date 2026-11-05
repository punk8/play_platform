import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Eip1193Provider } from "./adapters";

const account = "0x1111111111111111111111111111111111111111";
const nextAccount = "0x2222222222222222222222222222222222222222";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ethereum", undefined);
});

function renderAt(hash = "overview") {
  window.history.replaceState(null, "", `/#${hash}`);
  return render(<App />);
}

async function openWallet(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getAllByRole("button", { name: "Connect wallet" })[0],
  );
  return screen.getByRole("dialog", { name: "Connect your wallet" });
}

function connectedProvider() {
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts")
      return [account];
    if (method === "eth_chainId") return "0xb626";
    throw new Error(`Unexpected wallet request: ${method}`);
  });
  vi.stubGlobal("ethereum", { request } satisfies Eip1193Provider);
  return request;
}

describe("deposit and withdrawal previews", () => {
  it.each([
    ["-1", "Enter a positive amount using numbers and a decimal point."],
    ["1.123", "Use no more than 2 decimal places."],
    ["0", "Enter an amount greater than zero."],
  ])(
    "prevents reviewing invalid amount %s, including form submission",
    async (amount, message) => {
      const user = userEvent.setup();
      const request = connectedProvider();
      renderAt("vault/nvda-usdg");
      await user.click(screen.getByRole("button", { name: "Preview deposit" }));
      const dialog = screen.getByRole("dialog", { name: "Preview deposit" });
      const input = within(dialog).getByLabelText(
        "Illustrative deposit amount",
      );
      await user.type(input, amount);
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAccessibleDescription(message);
      expect(
        within(dialog).getByRole("button", { name: "Review preview" }),
      ).toBeDisabled();
      await user.click(input);
      await user.keyboard("{Enter}");
      expect(
        screen.queryByRole("dialog", { name: "Review deposit preview" }),
      ).not.toBeInTheDocument();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("allows valid preview input and keeps a connected-wallet deposit non-executable", async () => {
    const user = userEvent.setup();
    const request = connectedProvider();
    renderAt();
    expect(request).not.toHaveBeenCalled();
    const walletDialog = await openWallet(user);
    await user.click(
      within(walletDialog).getByRole("button", {
        name: "Connect browser wallet",
      }),
    );
    await screen.findByRole("button", { name: "0x1111…1111" });
    await user.click(screen.getByRole("button", { name: /Preview deposit/ }));
    const chooser = screen.getByRole("dialog", { name: "Choose a vault" });
    await user.click(
      within(chooser).getByRole("button", { name: /NVDA.*NVIDIA/ }),
    );
    const deposit = screen.getByRole("dialog", { name: "Preview deposit" });
    const funding = within(deposit).getByRole("region", {
      name: "Funding route availability",
    });
    expect(within(funding).getByText("You send")).toBeVisible();
    expect(within(funding).getByText("No verified input routes")).toBeVisible();
    expect(within(funding).getByText("Vault holds")).toBeVisible();
    expect(within(funding).getByText("NVDA / USDG")).toBeVisible();
    expect(within(deposit).queryByRole("combobox")).not.toBeInTheDocument();
    expect(
      within(deposit).getByRole("button", { name: "Review preview" }),
    ).toBeDisabled();
    await user.click(within(deposit).getByRole("button", { name: "$500" }));
    expect(
      within(deposit).getByRole("button", { name: "Review preview" }),
    ).toBeEnabled();
    expect(within(deposit).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(
      within(deposit).getByText(
        /A live liquidity position has changing asset exposure and can lose value/,
      ),
    ).toBeVisible();
    await user.click(
      within(deposit).getByRole("button", { name: "Review preview" }),
    );
    const review = screen.getByRole("dialog", {
      name: "Review deposit preview",
    });
    expect(within(review).getByText("$500.00")).toBeVisible();
    expect(within(review).getByText("No verified contract")).not.toBeVisible();
    await user.click(within(review).getByText("Verification details"));
    expect(within(review).getByText("No verified contract")).toBeVisible();
    expect(within(review).getByText("No live quote")).toBeVisible();
    expect(
      within(review).getByRole("button", { name: "Deposit unavailable" }),
    ).toBeDisabled();
    await user.click(
      within(review).getByRole("button", { name: "Deposit unavailable" }),
    );
    await user.click(
      within(review).getByRole("button", { name: "Edit example amount" }),
    );
    expect(screen.getByLabelText("Illustrative deposit amount")).toHaveValue(
      "500",
    );
    expect(request.mock.calls.map(([input]) => input.method)).toEqual([
      "eth_requestAccounts",
      "eth_chainId",
    ]);
  });

  it("keeps withdrawal review unavailable without inventing an executable quote", async () => {
    const user = userEvent.setup();
    const request = connectedProvider();
    renderAt("vault/nvda-usdg");
    await user.click(
      screen.getByRole("button", { name: "Preview withdrawal" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Preview withdrawal" });
    await user.type(
      within(dialog).getByLabelText("Illustrative withdrawal value"),
      "125",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Review preview" }),
    );
    const review = screen.getByRole("dialog", {
      name: "Review withdrawal preview",
    });
    expect(
      within(review).getByRole("button", { name: "Withdrawal unavailable" }),
    ).toBeDisabled();
    expect(
      within(review).getByText("No transaction will be submitted"),
    ).toBeVisible();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("example data and discovery", () => {
  it("keeps fictional positions separate from a connected wallet and restores the unavailable live state", async () => {
    const user = userEvent.setup();
    connectedProvider();
    renderAt("portfolio");
    expect(
      screen.queryByText("EXAMPLE POSITION VALUE"),
    ).not.toBeInTheDocument();
    const walletDialog = await openWallet(user);
    await user.click(
      within(walletDialog).getByRole("button", {
        name: "Connect browser wallet",
      }),
    );
    await screen.findByRole("heading", { name: "Your wallet is connected." });
    expect(
      screen.getByText(/Live portfolio data is not available yet/),
    ).toBeVisible();
    expect(
      screen.queryByText("EXAMPLE POSITION VALUE"),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "View example portfolio" }),
    );
    expect(
      screen.getByText(
        "These positions are fictional and are not connected to your wallet.",
      ),
    ).toBeVisible();
    expect(screen.getAllByText("Not a real holding")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "0x1111…1111" })).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Exit example portfolio" }),
    );
    expect(
      screen.queryByText("EXAMPLE POSITION VALUE"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Live portfolio data is not available yet/),
    ).toBeVisible();
  });

  it("combines asset category and search filters and recovers from an empty result", async () => {
    const user = userEvent.setup();
    renderAt("vaults");
    const cards = () =>
      screen.queryAllByRole("button", { name: /^Explore .* vault$/ });
    expect(cards()).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: "Stock tokens" }));
    expect(cards()).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: /^Explore ETH/ }),
    ).not.toBeInTheDocument();
    await user.type(
      screen.getByRole("textbox", { name: "Search vaults" }),
      "nvidia",
    );
    expect(cards()).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Explore NVDA/ })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Crypto" }));
    expect(
      screen.getByRole("heading", { name: "No matching vaults" }),
    ).toBeVisible();
    expect(cards()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(screen.getByRole("textbox", { name: "Search vaults" })).toHaveValue(
      "",
    );
    expect(screen.getByRole("button", { name: "All vaults" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(cards()).toHaveLength(3);
  });
});

describe("wallet identification", () => {
  it("explains a missing browser wallet without creating an account", async () => {
    const user = userEvent.setup();
    renderAt();
    const dialog = await openWallet(user);
    await user.click(
      within(dialog).getByRole("button", { name: "Connect browser wallet" }),
    );
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "No browser wallet found.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Connect browser wallet" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /^0x/ }),
    ).not.toBeInTheDocument();
  });

  it("handles rejected permission and allows a fresh explicit retry", async () => {
    const user = userEvent.setup();
    const request = vi.fn().mockRejectedValue({ code: 4001 });
    vi.stubGlobal("ethereum", { request } satisfies Eip1193Provider);
    renderAt();
    const dialog = await openWallet(user);
    await user.click(
      within(dialog).getByRole("button", { name: "Connect browser wallet" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Connection request was declined.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Connect browser wallet" }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /^0x/ }),
    ).not.toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Connect browser wallet" }),
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(2, {
      method: "eth_requestAccounts",
    });
  });

  it("refreshes wallet identity on account changes and cleans up subscriptions on disconnect", async () => {
    const user = userEvent.setup();
    let accounts = [account];
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_requestAccounts" || method === "eth_accounts")
        return accounts;
      if (method === "eth_chainId") return "0xb626";
      throw new Error(`Unexpected wallet request: ${method}`);
    });
    vi.stubGlobal("ethereum", {
      request,
      on: (event, listener) => {
        listeners.set(event, listener);
      },
      removeListener: (event) => {
        listeners.delete(event);
      },
    } satisfies Eip1193Provider);
    renderAt();
    const dialog = await openWallet(user);
    await user.click(
      within(dialog).getByRole("button", { name: "Connect browser wallet" }),
    );
    await screen.findByRole("button", { name: "0x1111…1111" });
    expect(listeners.size).toBe(3);
    accounts = [nextAccount];
    await act(async () => {
      listeners.get("accountsChanged")?.(accounts);
    });
    await user.click(
      await screen.findByRole("button", { name: "0x2222…2222" }),
    );
    const wallet = screen.getByRole("dialog", { name: "Your wallet" });
    expect(within(wallet).getByText(nextAccount)).toBeVisible();
    expect(within(wallet).getByText("46630")).toBeVisible();
    await user.click(
      within(wallet).getByRole("button", { name: "Disconnect this app" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /^0x/ }),
      ).not.toBeInTheDocument(),
    );
    expect(listeners.size).toBe(0);
    expect(request.mock.calls.map(([input]) => input.method)).toEqual([
      "eth_requestAccounts",
      "eth_chainId",
      "eth_accounts",
      "eth_chainId",
    ]);
  });
});

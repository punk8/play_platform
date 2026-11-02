import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CashPotPage } from "./CashPot";
import { address, fixture, HASH } from "../test/cashPotMocks";

function view(f = fixture()) {
  return {
    f,
    ...render(
      <CashPotPage
        session={{ account: f.state.owner as `0x${string}`, chainId: 31337 }}
        provider={f.provider}
        reader={f.reader}
      />,
    ),
  };
}
describe("Cash Pot owner screen", () => {
  it("shows unconfigured empty state and blocked NFT proposal without synthetic balances", () => {
    render(
      <CashPotPage session={{ account: null, chainId: null }} config={null} />,
    );
    expect(screen.getByText("No owner position configured")).toBeVisible();
    expect(
      screen.getByRole("region", { name: "Blocked proposals" }),
    ).toHaveTextContent(
      "Current CashPotPosition contracts do not import or rebalance an existing NFT",
    );
    expect(
      screen.getByRole("button", { name: "Review idle funding" }),
    ).toBeDisabled();
  });
  it("shows exact current identity, balances, independent exit and unspecified returns", async () => {
    view();
    expect(await screen.findByText("10")).toBeVisible();
    expect(screen.getByText("20")).toBeVisible();
    expect(screen.getAllByText(address(1)).length).toBeGreaterThan(0);
    expect(screen.getByText(/USD value, APY, rewards/)).toBeVisible();
    expect(screen.getByText(/Independent of entry pause/)).toBeVisible();
    expect(
      screen.getByText("0 performance fee · 0 keeper bounty"),
    ).toBeVisible();
  });
  it("prepares a bounded token allowance and sends only after exact review confirmation", async () => {
    const user = userEvent.setup();
    const { f } = view();
    await screen.findByText("10");
    const group = screen.getByRole("group", { name: "Fund idle balances" });
    const amount = within(group).getByLabelText("Token 0 raw amount");
    await user.clear(amount);
    await user.type(amount, "5");
    await user.click(
      screen.getByRole("button", { name: "Review idle funding" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Review local transaction",
    });
    expect(dialog).toHaveTextContent(`spender ${f.state.position}`);
    expect(dialog).toHaveTextContent("120000000000000 wei");
    expect(
      f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
    ).toBe(false);
    await user.click(
      within(dialog).getByRole("button", {
        name: "Confirm exact local transaction",
      }),
    );
    expect(await screen.findByText(/Verified local receipt/)).toBeVisible();
    expect(
      f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
    ).toBe(true);
  });
  it("wallet account change closes review and clears owner action authority", async () => {
    const user = userEvent.setup();
    const { f, rerender } = view();
    await screen.findByText("10");
    await user.click(
      screen.getByRole("button", { name: "Review keeper revocation" }),
    );
    await screen.findByRole("dialog");
    f.setAccount(address(99));
    act(() => f.emit("accountsChanged"));
    rerender(
      <CashPotPage
        session={{ account: address(99) as `0x${string}`, chainId: 31337 }}
        provider={f.provider}
        reader={f.reader}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      await screen.findByText("Only the immutable position owner can execute."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Review keeper revocation" }),
    ).toBeDisabled();
  });
  it("refuses stale simulation after reviewed state changes", async () => {
    const user = userEvent.setup();
    const { f } = view();
    await screen.findByText("10");
    await user.click(
      screen.getByRole("button", { name: "Review fee collection" }),
    );
    const dialog = await screen.findByRole("dialog");
    f.state.fingerprint = HASH;
    await user.click(
      within(dialog).getByRole("button", {
        name: "Confirm exact local transaction",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "State or account changed",
    );
    expect(
      f.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction"),
    ).toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  it("requires explicit full exit minima and receiver acknowledgement", async () => {
    const user = userEvent.setup();
    view();
    await screen.findByText("10");
    const button = screen.getByRole("button", { name: "Review full exit" });
    expect(button).toBeDisabled();
    for (const label of [
      "Token 0 principal minimum",
      "Token 1 principal minimum",
      "Token 0 total minimum",
      "Token 1 total minimum",
    ])
      await user.type(screen.getByLabelText(label), "0");
    expect(button).toBeDisabled();
    await user.click(screen.getByRole("checkbox"));
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "principal minima 0 / 0, total minima 0 / 0 raw",
    );
  });
});

describe("Cash Pot pending receipt recovery", () => {
  it("exposes read-only verification after uncertain submit and retains authority block while pending", async () => {
    const user = userEvent.setup();
    const { f } = view();
    await screen.findByText("10");
    const original = f.rpc.getMockImplementation()!;
    let pending = false;
    f.rpc.mockImplementation(async (m, p) => {
      if (m === "eth_getTransactionReceipt") {
        if (!pending) throw Error("Receipt RPC interrupted");
        return null;
      }
      return original(m, p);
    });
    await user.click(
      screen.getByRole("button", { name: "Review keeper revocation" }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.click(
      within(dialog).getByRole("button", {
        name: "Confirm exact local transaction",
      }),
    );
    const recovery = await screen.findByRole("region", {
      name: "Pending transaction recovery",
    });
    expect(recovery).toHaveTextContent("Refresh does not clear");
    pending = true;
    await user.click(
      within(recovery).getByRole("button", { name: "Verify pending receipt" }),
    );
    expect(await screen.findByText(/Receipt still pending/)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Review keeper revocation" }),
    ).toBeDisabled();
  });
});

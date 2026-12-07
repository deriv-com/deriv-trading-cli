import { afterEach, describe, expect, test, vi } from "vitest";
import { defaultApiContext, type ApiContext, type Payload } from "../src/public-api.js";
import {
  buyCard,
  cancelCard,
  cancelTimeLeft,
  durationText,
  plainAmount,
  plainOrAbsent,
  resumeCard,
  resumeCardTerms,
  sellCard,
  signedProfit,
  startCard,
  subtractDecimals,
  symbolName,
  updateCard,
  userAmount,
} from "../src/real-money-card.js";
import type { Row } from "../src/output.js";
import { parseReply, rawNumber } from "../src/raw-json.js";
import { hasUnsafe, stripUnsafe } from "../src/unsafe-text.js";
import { fixture, replyWith, startStub, withReqId, type StubHandler, type WsStub } from "./support/ws-stub.js";

let stub: WsStub | undefined;

async function contextWith(handler: StubHandler): Promise<ApiContext> {
  stub = await startStub(handler);
  return { ...defaultApiContext, publicWsUrl: stub.url, timeoutMs: 2_000 };
}

/** Replies to `active_symbols` with one row for `R_100` named `name`. */
function namedR100(name: string): StubHandler {
  return (request, socket) =>
    socket.send(
      withReqId(
        JSON.stringify({ msg_type: "active_symbols", active_symbols: [{ underlying_symbol: "R_100", underlying_symbol_name: name }] }),
        request,
      ),
    );
}

afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

const contract = { accountId: "ROT90000002", contractId: "123456789", contractType: "MULTUP", symbolName: "Volatility 100 Index", currency: "USD" };

describe("card amounts and words", () => {
  test("[TSAF-002] userAmount adds zeros to two decimal places and never rounds", () => {
    expect(userAmount("12")).toBe("12.00");
    expect(userAmount("12.5")).toBe("12.50");
    expect(userAmount("12.50")).toBe("12.50");
    expect(userAmount("0.125")).toBe("0.125");
  });

  test("[TSAF-002] durationText names each unit, singular for 1", () => {
    expect(durationText({ duration: 5, unit: "t" })).toBe("5 ticks");
    expect(durationText({ duration: 1, unit: "t" })).toBe("1 tick");
    expect(durationText({ duration: 30, unit: "s" })).toBe("30 seconds");
    expect(durationText({ duration: 1, unit: "m" })).toBe("1 minute");
    expect(durationText({ duration: 2, unit: "h" })).toBe("2 hours");
    expect(durationText({ duration: 1, unit: "d" })).toBe("1 day");
  });

  test("[TSAF-002] signedProfit adds + above zero, keeps -, and refuses text that isn't a plain decimal", () => {
    expect(signedProfit("4.20")).toBe("+4.20");
    expect(signedProfit("-1.30")).toBe("-1.30");
    expect(signedProfit("0.00")).toBe("0.00");
    expect(signedProfit("1e3")).toBeUndefined();
    expect(signedProfit("--1")).toBeUndefined();
  });

  test("[TSAF-002] subtractDecimals is exact on the digits", () => {
    expect(subtractDecimals("10.45", "0.45")).toBe("10.00");
    expect(subtractDecimals("10", "0.455")).toBe("9.545");
    expect(subtractDecimals("0.30", "0.1")).toBe("0.20");
    expect(subtractDecimals("5", "3")).toBe("2");
    expect(subtractDecimals("1.00", "2.50")).toBe("-1.50");
  });
});

describe("plainOrAbsent", () => {
  const amount = (value: Parameters<typeof plainAmount>[0]) => plainAmount(value);

  test("[AUTO-010] accepts undefined and null as absent", () => {
    expect(plainOrAbsent(undefined, amount)).toEqual({ ok: true, value: undefined });
    expect(plainOrAbsent(null, amount)).toEqual({ ok: true, value: undefined });
  });

  test("[AUTO-010] accepts a plain value as parsed", () => {
    expect(plainOrAbsent("12.50", amount)).toEqual({ ok: true, value: "12.50" });
    expect(plainOrAbsent(rawNumber("7"), amount)).toEqual({ ok: true, value: "7" });
  });

  test("[AUTO-010] fails a value that isn't plain", () => {
    expect(plainOrAbsent("1e3", amount)).toEqual({ ok: false });
    expect(plainOrAbsent(rawNumber("5e2"), amount)).toEqual({ ok: false });
    expect(plainOrAbsent({ amount: "1" }, amount)).toEqual({ ok: false });
  });
});

describe("symbolName", () => {
  test("[TSAF-002] sends active_symbols brief on the public WebSocket and returns the symbol's name", async () => {
    const context = await contextWith(replyWith("active-symbols.json"));
    expect(await symbolName(context, "R_100")).toBe("Volatility 100 Index");
    expect(stub?.requests.map((text) => JSON.parse(text) as object)).toEqual([expect.objectContaining({ active_symbols: "brief" })]);
    expect(stub?.headers[0]).not.toHaveProperty("authorization");
  });

  test("[TSAF-002] falls back to the symbol for a missing row, a failed request, or a name that isn't plain", async () => {
    expect(await symbolName(await contextWith(replyWith("active-symbols.json")), "R_50")).toBe("R_50");
    await stub?.close();
    expect(
      await symbolName(await contextWith((request, socket) => socket.send(withReqId(fixture("error-invalid-symbol.json"), request))), "R_100"),
    ).toBe("R_100");
    await stub?.close();
    expect(await symbolName({ ...defaultApiContext, publicWsUrl: "ws://127.0.0.1:1", timeoutMs: 2_000 }, "R_100")).toBe("R_100");
    for (const name of ["Volatility\u001b[2K", "x".repeat(65), ""]) {
      expect(await symbolName(await contextWith(namedR100(name)), "R_100"), JSON.stringify(name)).toBe("R_100");
      await stub?.close();
    }
    expect(await symbolName(await contextWith(namedR100("x".repeat(64))), "R_100")).toBe("x".repeat(64));
  });

  test("[TSAF-002] falls back to the symbol for a name with a format character", async () => {
    for (const name of ["Volatility ‮100 Index", "Volatility​ 100 Index"]) {
      expect(await symbolName(await contextWith(namedR100(name)), "R_100"), JSON.stringify(name)).toBe("R_100");
      await stub?.close();
    }
  });

  test("[TRD-014] an abort while active_symbols is pending returns the symbol and closes the connection", async () => {
    const context = await contextWith(() => {});
    const lookup = new AbortController();
    const naming = symbolName({ ...context, timeoutMs: 60_000 }, "R_100", lookup.signal);
    await vi.waitFor(() => expect(stub?.requests).toHaveLength(1));
    lookup.abort();
    expect(await naming).toBe("R_100");
    await vi.waitFor(() => expect(stub?.closed).toBe(1));
  });

  test("[TRD-014] an already-aborted signal returns the symbol and opens no connection", async () => {
    const context = await contextWith(replyWith("active-symbols.json"));
    expect(await symbolName(context, "R_100", AbortSignal.abort())).toBe("R_100");
    expect(stub?.connections).toBe(0);
  });
});

describe("trade cards", () => {
  test("[TSAF-002] buy card for Multipliers", () => {
    expect(
      buyCard({
        accountId: "ROT90000002",
        contractType: "MULTUP",
        symbolName: "Volatility 100 Index",
        askPrice: "10.00",
        payout: "0",
        currency: "USD",
        multiplier: "100",
        dealCancellation: "60m",
      }),
    ).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Buy MULTUP on Volatility 100 Index",
      "  Price 10.00 USD · Multiplier x100 · Deal cancellation 60m",
      "  Maximum loss: 10.00 USD (your stake and any deal cancellation fee)",
      "Place this trade with real money? (y/N)",
    ]);
  });

  test("[TSAF-002] buy card splits the deal cancellation fee from the stake", () => {
    const multipliers = {
      accountId: "ROT90000002",
      contractType: "MULTUP",
      symbolName: "Volatility 100 Index",
      askPrice: "14.16",
      payout: "0",
      currency: "USD",
      multiplier: "100",
      dealCancellation: "60m",
    };
    expect(buyCard({ ...multipliers, cancellationFee: "4.16" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Buy MULTUP on Volatility 100 Index",
      "  Stake 10.00 USD · Multiplier x100 · Deal cancellation 60m (fee 4.16 USD)",
      "  Maximum loss: 14.16 USD (your stake and the deal cancellation fee)",
      "Place this trade with real money? (y/N)",
    ]);
    const unsplit = [
      "  Price 14.16 USD · Multiplier x100 · Deal cancellation 60m",
      "  Maximum loss: 14.16 USD (your stake and any deal cancellation fee)",
    ];
    expect(buyCard(multipliers).slice(2, 4)).toEqual(unsplit);
    expect(buyCard({ ...multipliers, cancellationFee: "20.00" }).slice(2, 4)).toEqual(unsplit);
    expect(buyCard({ ...multipliers, askPrice: "1.416e1", cancellationFee: "4.16" }).slice(2, 4)).toEqual([
      "  Price 1.416e1 USD · Multiplier x100 · Deal cancellation 60m",
      "  Maximum loss: 1.416e1 USD (your stake and any deal cancellation fee)",
    ]);
    const { accountId, contractType, symbolName: name, askPrice, payout, currency, multiplier } = multipliers;
    expect(
      buyCard({ accountId, contractType, symbolName: name, askPrice, payout, currency, multiplier, cancellationFee: "4.16" }).slice(2, 4),
    ).toEqual(["  Stake 14.16 USD · Multiplier x100", "  Maximum loss: 14.16 USD (your full stake)"]);
  });

  test("[TSAF-002] buy card with a payout and a duration, and with no details", () => {
    const base = { accountId: "ROT90000002", contractType: "CALL", symbolName: "R_100", askPrice: "10.00", currency: "USD" };
    expect(buyCard({ ...base, payout: "19.55", duration: { duration: 5, unit: "t" } })[2]).toBe("  Stake 10.00 USD · Payout 19.55 USD · 5 ticks");
    expect(buyCard(base)[2]).toBe("  Stake 10.00 USD");
  });

  test("[TSAF-002] buy card shows the barriers, growth rate and limits after the duration with their digits as sent", () => {
    const base = { accountId: "ROT90000002", contractType: "CALL", symbolName: "R_100", askPrice: "10.00", currency: "USD" };
    expect(buyCard({ ...base, payout: "19.55", duration: { duration: 5, unit: "t" }, barrier: "+0.50" })[2]).toBe(
      "  Stake 10.00 USD · Payout 19.55 USD · 5 ticks · Barrier +0.50",
    );
    expect(buyCard({ ...base, payout: "19.55", duration: { duration: 1, unit: "m" }, barrier: "+0.50", barrier2: "-0.50" })[2]).toBe(
      "  Stake 10.00 USD · Payout 19.55 USD · 1 minute · Barrier +0.50 · Barrier 2 -0.50",
    );
    expect(buyCard({ ...base, payout: "0", growthRate: "0.05", takeProfit: "5", stopLoss: "3" })[2]).toBe(
      "  Stake 10.00 USD · Growth rate 0.05 · Take profit 5 USD · Stop loss 3 USD",
    );
    expect(
      buyCard({
        ...base,
        askPrice: "14.16",
        payout: "0",
        multiplier: "100",
        dealCancellation: "60m",
        cancellationFee: "4.16",
        takeProfit: "5",
        stopLoss: "3.50",
      })[2],
    ).toBe("  Stake 10.00 USD · Multiplier x100 · Deal cancellation 60m (fee 4.16 USD) · Take profit 5 USD · Stop loss 3.50 USD");
    expect(buyCard({ ...base, takeProfit: "5.10", stopLoss: "3.000" })[2]).toBe("  Stake 10.00 USD · Take profit 5.10 USD · Stop loss 3.000 USD");
  });

  test("[TSAF-002] sell card at the market price, with a minimum price, and with parts left out", () => {
    expect(sellCard({ ...contract, bidPrice: "14.20", profit: "+4.20" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 123456789: MULTUP on Volatility 100 Index",
      "  You get: about 14.20 USD (market price) · Profit or loss: +4.20 USD",
      "Sell this contract with real money? (y/N)",
    ]);
    expect(sellCard({ ...contract, bidPrice: "14.20", profit: "+4.20", minPrice: "12" })[2]).toBe("  You get: at least 12.00 USD");
    expect(sellCard({ ...contract, bidPrice: "14.20" })[2]).toBe("  You get: about 14.20 USD (market price)");
    expect(sellCard({ accountId: "ROT90000002", contractId: "123456789", currency: "USD" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 123456789",
      "Sell this contract with real money? (y/N)",
    ]);
    expect(sellCard({ accountId: "ROT90000002", contractId: "123456789", symbolName: "Volatility 100 Index", currency: "USD" })[1]).toBe(
      "  Sell contract 123456789",
    );
    expect(sellCard({ accountId: "ROT90000002", contractId: "123456789", contractType: "CALL", currency: "USD" })[1]).toBe(
      "  Sell contract 123456789: CALL",
    );
  });

  test("[TSAF-002] Sell card with a minimum price that doesn't apply", () => {
    expect(sellCard({ ...contract, bidPrice: "14.20", profit: "+4.20", priceIgnored: true })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 123456789: MULTUP on Volatility 100 Index",
      "  You get: about 14.20 USD (market price) · Profit or loss: +4.20 USD",
      "  --price doesn't apply to this contract type: it sells at the market price.",
      "Sell this contract with real money? (y/N)",
    ]);
    expect(sellCard({ ...contract, priceIgnored: true })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 123456789: MULTUP on Volatility 100 Index",
      "  --price doesn't apply to this contract type: it sells at the market price.",
      "Sell this contract with real money? (y/N)",
    ]);
  });

  test("[TSAF-002] cancel card subtracts the fee from the buy price, and has no stake line with no fee", () => {
    expect(cancelCard({ ...contract, buyPrice: "10.45", fee: "0.45" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Cancel contract 123456789: MULTUP on Volatility 100 Index",
      "  Deal cancellation returns your stake: 10.00 USD",
      "Cancel this contract? (y/N)",
    ]);
    expect(cancelCard({ ...contract, buyPrice: "10.45" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Cancel contract 123456789: MULTUP on Volatility 100 Index",
      "Cancel this contract? (y/N)",
    ]);
    expect(cancelCard(contract)).toHaveLength(3);
  });

  test("[TRD-020] a sell card that can't be sold leaves out You get and ends with a plain line", () => {
    expect(sellCard({ ...contract, bidPrice: "9.43", profit: "-0.57", unsellable: "deal-cancellation" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 123456789: MULTUP on Volatility 100 Index",
      "  Profit or loss: -0.57 USD",
      "Sell is available once your contract is worth more than your stake.",
    ]);
    expect(sellCard({ ...contract, bidPrice: "9.43", profit: "-0.57", unsellable: "other", priceIgnored: true })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Sell contract 123456789: MULTUP on Volatility 100 Index",
      "  Profit or loss: -0.57 USD",
      "  --price doesn't apply to this contract type: it sells at the market price.",
      "You can't sell this contract right now.",
    ]);
  });

  test("[TRD-021] cancel card with the time left", () => {
    expect(cancelCard({ ...contract, buyPrice: "10.45", fee: "0.45", timeLeft: "04:59" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Cancel contract 123456789: MULTUP on Volatility 100 Index",
      "  Deal cancellation returns your stake: 10.00 USD",
      "  Cancel: 04:59 left",
      "Cancel this contract? (y/N)",
    ]);
  });

  test("[TRD-021] the cancel time left is date_expiry less current_spot_time, as mm:ss, floored at 00:00", () => {
    const at = (expiry: string, spot: string) => ({ cancellation: { date_expiry: rawNumber(expiry) }, current_spot_time: rawNumber(spot) });
    expect(cancelTimeLeft(at("1762430700", "1762430401"))).toBe("04:59");
    expect(cancelTimeLeft(at("1762434000", "1762430400"))).toBe("60:00");
    expect(cancelTimeLeft(at("1762430400", "1762430400"))).toBe("00:00");
    expect(cancelTimeLeft(at("1762430400", "1762430500"))).toBe("00:00");
    expect(cancelTimeLeft({ current_spot_time: rawNumber("1762430400") })).toBeUndefined();
    expect(cancelTimeLeft({ cancellation: { date_expiry: rawNumber("1762430700") } })).toBeUndefined();
    expect(cancelTimeLeft(at("1762430700.5", "1762430400"))).toBeUndefined();
    expect(cancelTimeLeft({ cancellation: { date_expiry: "1762430700" }, current_spot_time: rawNumber("1762430400") })).toBeUndefined();
  });

  test("[TSAF-002] cancel card leaves out the stake line when the fee isn't a plain decimal", () => {
    expect(cancelCard({ ...contract, buyPrice: "10.45" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Cancel contract 123456789: MULTUP on Volatility 100 Index",
      "Cancel this contract? (y/N)",
    ]);
  });

  test("[TSAF-002] update card lists each change in order", () => {
    expect(updateCard({ ...contract, takeProfit: "5", stopLoss: false })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Update contract 123456789: MULTUP on Volatility 100 Index",
      "  Take profit: 5.00 USD · Stop loss: removed",
      "Update this contract? (y/N)",
    ]);
    expect(updateCard({ ...contract, takeProfit: false })[2]).toBe("  Take profit: removed");
    expect(updateCard({ ...contract, stopLoss: "2.5" })[2]).toBe("  Stop loss: 2.50 USD");
  });
});

describe("run cards", () => {
  const start = { accountId: "ROT90000002", strategyId: "martingale", symbolName: "Volatility 100 Index", contractType: "CALL", currency: "USD" };

  test("[AUTO-006] start card with the default limit", () => {
    expect(
      startCard({
        ...start,
        duration: { duration: 5, unit: "t" },
        params: { initial_stake: "10.00", max_stake: rawNumber("500.00"), take_profit: "20.00", stop_loss: "50.00" },
        typed: ["initial_stake", "take_profit", "stop_loss"],
      }),
    ).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Start martingale on Volatility 100 Index · CALL · 5 ticks",
      "  Stake from 10.00 USD up to 500.00 USD per contract",
      "  Stops after a total loss of 50.00 USD or a total profit of 20.00 USD",
      "This run keeps trading real money until it stops or you stop it.",
      "Start this run with real money? (y/N)",
    ]);
  });

  test("[AUTO-006] start card stakes and stops for each case", () => {
    const stakes = (params: Record<string, string>) => startCard({ ...start, params, typed: Object.keys(params) })[2];
    expect(stakes({ initial_stake: "10" })).toBe("  Stake from 10.00 USD, with no cap per contract");
    expect(stakes({ max_stake: "500" })).toBe("  Stake up to 500.00 USD per contract");
    expect(stakes({})).toBe("  No cap on the stake per contract");
    expect(startCard({ ...start, params: { take_profit: "5" }, typed: ["take_profit"] })[3]).toBe("  Stops after a total profit of 5.00 USD");
    expect(startCard({ ...start, params: {}, typed: [] })).toHaveLength(5);
    expect(startCard({ ...start, params: {}, typed: [] })[1]).toBe("  Start martingale on Volatility 100 Index · CALL");
  });

  describe("start card contract terms", () => {
    const terms = (extra: Record<string, string>, duration?: { duration: number; unit: string }) =>
      startCard({ ...start, ...(duration && { duration }), ...extra, params: {}, typed: [] })[1];

    test.each([
      [{ barrier: "+5.00" }, "Barrier +5.00"],
      [{ barrier2: "-0.50" }, "Barrier 2 -0.50"],
      [{ multiplier: "100" }, "Multiplier x100"],
      [{ growthRate: "0.05" }, "Growth rate 0.05"],
      [{ takeProfit: "5" }, "Take profit 5 USD per contract"],
      [{ stopLoss: "3.50" }, "Stop loss 3.50 USD per contract"],
    ])("[AUTO-006] start card shows %j as %s", (extra, text) => {
      expect(terms(extra)).toBe(`  Start martingale on Volatility 100 Index · CALL · ${text}`);
    });

    test("[AUTO-006] start card shows every contract term in order after the duration", () => {
      expect(
        terms(
          { stopLoss: "3", takeProfit: "5", growthRate: "0.05", multiplier: "100", barrier2: "-0.50", barrier: "+0.50" },
          { duration: 1, unit: "m" },
        ),
      ).toBe(
        "  Start martingale on Volatility 100 Index · CALL · 1 minute · Barrier +0.50 · Barrier 2 -0.50 · Multiplier x100 · Growth rate 0.05 · Take profit 5 USD per contract · Stop loss 3 USD per contract",
      );
    });

    test("[AUTO-006] start card with no contract terms is unchanged", () => {
      expect(terms({}, { duration: 5, unit: "t" })).toBe("  Start martingale on Volatility 100 Index · CALL · 5 ticks");
      expect(startCard({ ...start, params: {}, typed: [] })).toHaveLength(5);
    });
  });

  test("[AUTO-006] start card keeps the digits of an amount the user didn't type", () => {
    expect(startCard({ ...start, params: { initial_stake: "1", max_stake: rawNumber("1000") }, typed: ["initial_stake"] })[2]).toBe(
      "  Stake from 1.00 USD up to 1000 USD per contract",
    );
    expect(startCard({ ...start, params: { max_stake: rawNumber("50") }, typed: ["max_stake"] })[2]).toBe("  Stake up to 50.00 USD per contract");
  });

  test("[AUTO-006] start card shows a sent number that isn't a plain decimal as its digits", () => {
    expect(startCard({ ...start, params: { initial_stake: "10", max_stake: rawNumber("5e2") }, typed: ["initial_stake", "max_stake"] })[2]).toBe(
      "  Stake from 10.00 USD up to 5e2 USD per contract",
    );
    expect(
      startCard({ ...start, params: { stop_loss: rawNumber("5e1"), take_profit: rawNumber("-5") }, typed: ["stop_loss", "take_profit"] })[3],
    ).toBe("  Stops after a total loss of 5e1 USD or a total profit of -5 USD");
    expect(
      startCard({
        ...start,
        params: { initial_stake: "10", max_stake: "5e2", stop_loss: "\u001b[2K" },
        typed: ["initial_stake", "max_stake", "stop_loss"],
      }).slice(2, 5),
    ).toEqual(["  Stake from 10.00 USD per contract", '  max_stake: "5e2"', '  stop_loss: "\\u001b[2K"']);
  });

  test("[AUTO-006] start card shows a stake or stop string that isn't a plain decimal on its own line, not in the stake and stop lines", () => {
    const stops = (params: Record<string, unknown>) => startCard({ ...start, params: params as Payload, typed: [] }).slice(2, -2);
    expect(stops({ initial_stake: "10", stop_loss: "5e3", take_profit: "20" })).toEqual([
      "  Stake from 10 USD, with no cap per contract",
      "  Stops after a total profit of 20 USD",
      '  stop_loss: "5e3"',
    ]);
    for (const value of ["-50", " 50", "050"]) {
      expect(stops({ stop_loss: value })).toEqual(["  No cap on the stake per contract", `  stop_loss: "${value}"`]);
    }
    expect(stops({ stop_loss: "5", take_profit: "6" })).toEqual([
      "  No cap on the stake per contract",
      "  Stops after a total loss of 5 USD or a total profit of 6 USD",
    ]);
  });

  test("[AUTO-006] start card never says there is no cap while a max_stake string that isn't a plain decimal is sent", () => {
    const lines = (params: Record<string, unknown>) => startCard({ ...start, params: params as Payload, typed: [] }).slice(2, -2);
    expect(lines({ max_stake: "5e2", initial_stake: "10" })).toEqual(["  Stake from 10 USD per contract", '  max_stake: "5e2"']);
    expect(lines({ max_stake: "5e2" })).toEqual(['  max_stake: "5e2"']);
    expect(lines({ max_stake: "5e2", stop_loss: "5" })).toEqual(["  Stops after a total loss of 5 USD", '  max_stake: "5e2"']);
    for (const card of [lines({ max_stake: "5e2", initial_stake: "10" }), lines({ max_stake: "5e2" })]) {
      expect(card.join("\n")).not.toMatch(/no cap/i);
    }
  });

  test("[AUTO-006] a max_stake of null counts as absent on the start and resume cards", () => {
    const params = { initial_stake: "10.00", max_stake: null } as unknown as Payload;
    const resume = (p: Payload) => resumeCard({ accountId: "ROT90000002", runId: "r1", params: p, currency: "USD" });
    expect(resume(params)[2]).toBe("  Stake from 10.00 USD, with no cap per contract");
    expect(startCard({ ...start, params, typed: [] })[2]).toBe("  Stake from 10.00 USD, with no cap per contract");
    expect(startCard({ ...start, params: { max_stake: null } as unknown as Payload, typed: [] })[2]).toBe("  No cap on the stake per contract");
    expect(resume(params).join("\n")).not.toContain("max_stake:");
  });

  test("[AUTO-006] start card shows a stake or stop key of null once, with no `<name>: null` line", () => {
    const card = (params: Record<string, unknown>) => startCard({ ...start, params: params as Payload, typed: [] });
    expect(card({ initial_stake: "10.00", max_stake: null })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Start martingale on Volatility 100 Index · CALL",
      "  Stake from 10.00 USD, with no cap per contract",
      "This run keeps trading real money until it stops or you stop it.",
      "Start this run with real money? (y/N)",
    ]);
    expect(card({ initial_stake: "10.00", max_stake: "200.00", stop_loss: null })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Start martingale on Volatility 100 Index · CALL",
      "  Stake from 10.00 USD up to 200.00 USD per contract",
      "This run keeps trading real money until it stops or you stop it.",
      "Start this run with real money? (y/N)",
    ]);
  });

  describe("start card strategy parameters", () => {
    const shown = (params: Record<string, unknown>, typed: string[] = Object.keys(params)) =>
      startCard({ ...start, params: params as Payload, typed }).slice(3, -2);

    test("[AUTO-006] start card shows multiplier with the digits sent and no zeros added", () => {
      expect(shown({ multiplier: rawNumber("10") })).toEqual(["  Stake grows x10 after a loss"]);
      expect(shown({ multiplier: rawNumber("2.50") })).toEqual(["  Stake grows x2.50 after a loss"]);
      expect(shown({ multiplier: rawNumber("2.5") })).toEqual(["  Stake grows x2.5 after a loss"]);
    });

    test("[AUTO-006] start card shows unit as an amount, padded when typed and as sent otherwise", () => {
      const line = (amount: string) => `  Stake increases by ${amount} USD after a loss, decreases after a win`;
      expect(shown({ unit: "0.5" })).toEqual([line("0.50")]);
      expect(shown({ unit: "0.5" }, [])).toEqual([line("0.5")]);
      expect(shown({ unit: rawNumber("2") })).toEqual([line("2.00")]);
      expect(shown({ unit: rawNumber("5e-1") })).toEqual(["  unit: 5e-1"]);
    });

    test("[AUTO-006] start card words multiplier only above 1 and unit only above 0", () => {
      expect(shown({ multiplier: rawNumber("2") })).toEqual(["  Stake grows x2 after a loss"]);
      expect(shown({ multiplier: rawNumber("1.00000000000000001") })).toEqual(["  Stake grows x1.00000000000000001 after a loss"]);
      expect(shown({ unit: "0.00000000000000000001" }, [])).toEqual([
        "  Stake increases by 0.00000000000000000001 USD after a loss, decreases after a win",
      ]);
      for (const multiplier of ["1", "0.5", "0"])
        expect(shown({ multiplier: rawNumber(multiplier) })).toEqual([`  Stake multiplier after a loss: ${multiplier}`]);
      expect(shown({ unit: "-1" })).toEqual(['  unit: "-1"']);
      expect(shown({ unit: rawNumber("-1") })).toEqual(["  unit: -1"]);
      expect(shown({ unit: "0" })).toEqual(['  unit: "0"']);
    });

    test("[AUTO-006] start card shows max_contracts as a count and 0 as sent", () => {
      expect(shown({ max_contracts: rawNumber("0") })).toEqual(["  max_contracts: 0"]);
      expect(shown({ max_contracts: rawNumber("1") })).toEqual(["  Up to 1 contract"]);
      expect(shown({ max_contracts: rawNumber("20") })).toEqual(["  Up to 20 contracts"]);
    });

    test("[AUTO-006] start card shows multiplier, unit and max_contracts first, then the rest in the order sent", () => {
      expect(shown({ cooldown: rawNumber("5"), max_contracts: rawNumber("3"), unit: "1", multiplier: rawNumber("2"), mode: "fast" })).toEqual([
        "  Stake grows x2 after a loss",
        "  Stake increases by 1.00 USD after a loss, decreases after a win",
        "  Up to 3 contracts",
        "  cooldown: 5",
        '  mode: "fast"',
      ]);
    });

    test("[AUTO-006] start card shows other parameters by name and value", () => {
      expect(
        shown({
          cooldown: rawNumber("5"),
          mode: "fast",
          allow_hedging: true,
          off: false,
          empty: "",
          levels: [rawNumber("1"), rawNumber("2")],
          nested: { a: rawNumber("1.50") },
          nothing: null,
        }),
      ).toEqual([
        "  cooldown: 5",
        '  mode: "fast"',
        "  allow_hedging: true",
        "  off: false",
        '  empty: ""',
        "  levels: [1,2]",
        '  nested: {"a":1.50}',
        "  nothing: null",
      ]);
    });

    test("[AUTO-006] start card falls back to name and value when a known parameter has an unexpected shape", () => {
      expect(shown({ multiplier: rawNumber("1e1") })).toEqual(["  Stake multiplier after a loss: 1e1"]);
      expect(shown({ multiplier: "x" })).toEqual(['  Stake multiplier after a loss: "x"']);
      expect(shown({ unit: "abc" })).toEqual(['  unit: "abc"']);
      expect(shown({ unit: true })).toEqual(["  unit: true"]);
      expect(shown({ max_contracts: rawNumber("-1") })).toEqual(["  max_contracts: -1"]);
      expect(shown({ max_contracts: rawNumber("1.5") })).toEqual(["  max_contracts: 1.5"]);
      expect(shown({ max_contracts: "7" })).toEqual(["  Up to 7 contracts"]);
    });

    test("[AUTO-006] start card escapes control and format characters in names and values", () => {
      const lines = shown({ "mo\u202ede": "fast\u001b[2K", list: ["a\u0007"], tag: "x\u{e0001}y", pad: "\u009b" });
      expect(lines).toEqual(['  "mo\\u202ede": "fast\\u001b[2K"', '  list: ["a\\u0007"]', '  tag: "x\\udb40\\udc01y"', '  pad: "\\u009b"']);
      for (const line of lines) expect(hasUnsafe(line), line).toBe(false);
      expect(shown({ multiplier: "1\u001b" })).toEqual(['  Stake multiplier after a loss: "1\\u001b"']);
    });

    test("[AUTO-006] start card escapes a backslash once in an object or array", () => {
      expect(shown({ mode: "a\u001bb", levels: ["a\u001bb"] })).toEqual(['  mode: "a\\u001bb"', '  levels: ["a\\u001bb"]']);
      expect(shown({ levels: ['a"b'] })).toEqual(['  levels: ["a\\"b"]']);
      expect(shown({ levels: ["a\\u001bb"] })).toEqual(['  levels: ["a\\\\u001bb"]']);
      expect(shown({ levels: ["a\u202eb", "c\u2028d", "e\u009bf"], nested: { "k\u202e": "v" } })).toEqual([
        '  levels: ["a\\u202eb","c\\u2028d","e\\u009bf"]',
        '  nested: {"k\\u202e":"v"}',
      ]);
    });

    test("[AUTO-006] start card writes a character outside the BMP in an object or array as two UTF-16 escapes", () => {
      const levels = ["\u{E0001}"];
      const [line = ""] = shown({ levels });
      expect(line).toBe('  levels: ["\\udb40\\udc01"]');
      expect(JSON.parse(line.slice("  levels: ".length))).toEqual(levels);
      expect(shown({ levels: ["a\u001bb"] })).toEqual(['  levels: ["a\\u001bb"]']);
      expect(shown({ tag: "x\u{E0001}y" })).toEqual(['  tag: "x\\udb40\\udc01y"']);
    });

    test("[AUTO-006] start card writes a lone surrogate as its escape, apart from a real U+FFFD", () => {
      const lone = shown({ mode: "\ud800" });
      const replacement = shown({ mode: "�" });
      expect(lone).toEqual(['  mode: "\\ud800"']);
      expect(replacement).toEqual(['  mode: "�"']);
      expect(lone).not.toEqual(replacement);
      const levels = ["\ud800"];
      const [line = ""] = shown({ levels });
      expect(line).toBe('  levels: ["\\ud800"]');
      expect(JSON.parse(line.slice("  levels: ".length))).toEqual(levels);
      expect(shown({ tag: "x\u{1F600}y" })).toEqual(['  tag: "x\u{1F600}y"']);
    });

    test("[AUTO-006] start card escapes a line separator and a paragraph separator", () => {
      const lines = shown({ "a\u2028b": "c\u2029d", plain: "x\u2028" });
      expect(lines).toEqual(['  "a\\u2028b": "c\\u2029d"', '  plain: "x\\u2028"']);
      for (const line of lines) expect(hasUnsafe(line), line).toBe(false);
    });

    test("[AUTO-006] start card writes a backslash as two, so a real control character and its literal text differ", () => {
      const real = shown({ mode: "a\u001bb" });
      const literal = shown({ mode: "a\\u001bb" });
      expect(real).toEqual(['  mode: "a\\u001bb"']);
      expect(literal).toEqual(['  mode: "a\\\\u001bb"']);
      expect(real).not.toEqual(literal);
      expect(shown({ "a\\b": "c\\d" })).toEqual(['  "a\\\\b": "c\\\\d"']);
      expect(shown({ mode: "fast", path: "a/b" })).toEqual(['  mode: "fast"', '  path: "a/b"']);
    });

    test("[AUTO-006] start card writes text in double quotes, so an empty string and two double quotes differ", () => {
      expect(shown({ mode: "" })).toEqual(['  mode: ""']);
      expect(shown({ mode: '""' })).toEqual(['  mode: "\\"\\""']);
      expect(shown({ mode: "5" })).toEqual(['  mode: "5"']);
      expect(shown({ mode: rawNumber("5") })).toEqual(["  mode: 5"]);
      expect(shown({ flag: false, nul: null })).toEqual(["  flag: false", "  nul: null"]);
      expect(shown({ levels: [rawNumber("1"), "a"] })).toEqual(['  levels: [1,"a"]']);
      expect(startCard({ ...start, params: { multiplier: "1e1", max_stake: "5e2", stop_loss: "abc" }, typed: [] }).slice(2, -2)).toEqual([
        '  Stake multiplier after a loss: "1e1"',
        '  max_stake: "5e2"',
        '  stop_loss: "abc"',
      ]);
    });

    test("[AUTO-006] start card writes a name that isn't a plain identifier as JSON", () => {
      expect(shown({ "mode: safe": "aggressive" })).toEqual(['  "mode: safe": "aggressive"']);
      expect(shown({ mode: "safe: aggressive" })).toEqual(['  mode: "safe: aggressive"']);
      expect(shown({ "na\u001bme": rawNumber("1"), "kebab-case": rawNumber("1"), _ok9: rawNumber("1") })).toEqual([
        '  "na\\u001bme": 1',
        '  "kebab-case": 1',
        "  _ok9: 1",
      ]);
    });

    test("[AUTO-006] start card text, object and array values parse back to the value sent", () => {
      const values = [
        "fast",
        "",
        '""',
        "5",
        "a\u001bb",
        "a\\u001bb",
        "a\nb",
        "a\u2028b",
        "\u202e",
        "\u{E0001}",
        "\ud800",
        "\ufffd",
        "safe: aggressive",
        ["a\u001bb", "\u{E0001}"],
        { k: "\ud800" },
      ];
      for (const value of values) {
        const [line = ""] = shown({ mode: value });
        expect(hasUnsafe(line), line).toBe(false);
        expect(JSON.parse(line.slice("  mode: ".length))).toEqual(value);
      }
    });

    test("[AUTO-006] start card writes the letters of right-to-left scripts as escapes that parse back to the value sent", () => {
      expect(shown({ levels: ["א", "ב"] })).toEqual(['  levels: ["\\u05d0","\\u05d1"]']);
      expect(shown({ mode: "שלום", tag: "مرحبا" })).toEqual([
        '  mode: "\\u05e9\\u05dc\\u05d5\\u05dd"',
        '  tag: "\\u0645\\u0631\\u062d\\u0628\\u0627"',
      ]);
      expect(shown({ mode: "a א b" })).toEqual(['  mode: "a \\u05d0 b"']);
      for (const value of ["שלום", "مرحبا", ["א", "ב"], { k: "ܐ" }, "ހ", "ߊ", "ࠀ", "ࡀ", "\u{1E900}", "\u{10D00}", "plain"]) {
        const [line = ""] = shown({ mode: value });
        expect(/[\u0590-\u08ff\u{1e800}-\u{1efff}\u{10d00}-\u{10d3f}]/u.test(line), line).toBe(false);
        expect(JSON.parse(line.slice("  mode: ".length))).toEqual(value);
      }
    });

    test("[AUTO-006] hasUnsafe and stripUnsafe leave a line and a paragraph separator alone", () => {
      expect(hasUnsafe("a\u2028b")).toBe(false);
      expect(hasUnsafe("a\u2029b")).toBe(false);
      expect(hasUnsafe("a\u001bb")).toBe(true);
      expect(hasUnsafe("a\u202eb")).toBe(true);
      expect(stripUnsafe("a\u2028b\u2029c")).toBe("a\u2028b\u2029c");
      expect(stripUnsafe("a\u001bb\u202ec")).toBe("abc");
    });

    test("[AUTO-006] start card does not repeat the stake and stop parameters or show an undefined value", () => {
      expect(
        startCard({
          ...start,
          params: {
            initial_stake: "10",
            max_stake: "500",
            stop_loss: "5",
            take_profit: "6",
            gone: undefined,
            cooldown: rawNumber("5"),
          } as unknown as Payload,
          typed: ["initial_stake"],
        }),
      ).toEqual([
        "REAL MONEY · Account ROT90000002",
        "  Start martingale on Volatility 100 Index · CALL",
        "  Stake from 10.00 USD up to 500 USD per contract",
        "  Stops after a total loss of 5 USD or a total profit of 6 USD",
        "  cooldown: 5",
        "This run keeps trading real money until it stops or you stop it.",
        "Start this run with real money? (y/N)",
      ]);
    });

    test("[AUTO-006] start card is unchanged when no other parameter is sent", () => {
      const params = { initial_stake: "10", max_stake: rawNumber("500.00"), stop_loss: "5", take_profit: "6" };
      expect(startCard({ ...start, params, typed: ["initial_stake"] })).toHaveLength(6);
      expect(startCard({ ...start, params: {}, typed: [] })).toHaveLength(5);
    });

    test("[AUTO-006] resume card leaves out multiplier, unit, max_contracts and other parameters", () => {
      const params = { initial_stake: "10.00", multiplier: rawNumber("10"), unit: "0.5", max_contracts: rawNumber("20"), cooldown: rawNumber("5") };
      expect(resumeCard({ accountId: "ROT90000002", runId: "r1", params, currency: "USD" })).toEqual([
        "REAL MONEY · Account ROT90000002",
        "  Resume run r1",
        "  Stake from 10.00 USD, with no cap per contract",
        "This run keeps trading real money until it stops or you stop it.",
        "Stop it any time: deriv auto stop r1",
        "Resume this run with real money? (y/N)",
      ]);
    });
  });

  test("[AUTO-006] resume card, and with parts missing", () => {
    expect(
      resumeCard({
        accountId: "ROT90000002",
        runId: "r1",
        strategyId: "martingale",
        symbolName: "Volatility 100 Index",
        contractType: "CALL",
        params: { initial_stake: "10.00", max_stake: "500.00", stop_loss: "50.00" },
        currency: "USD",
      }),
    ).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Resume run r1: martingale on Volatility 100 Index · CALL",
      "  Stake from 10.00 USD up to 500.00 USD per contract",
      "  Stops after a total loss of 50.00 USD",
      "This run keeps trading real money until it stops or you stop it.",
      "Stop it any time: deriv auto stop r1",
      "Resume this run with real money? (y/N)",
    ]);
    expect(resumeCard({ accountId: "ROT90000002", runId: "r1", params: {}, currency: "USD" })).toEqual([
      "REAL MONEY · Account ROT90000002",
      "  Resume run r1",
      "This run keeps trading real money until it stops or you stop it.",
      "Stop it any time: deriv auto stop r1",
      "Resume this run with real money? (y/N)",
    ]);
    expect(resumeCard({ accountId: "ROT90000002", runId: "r1", contractType: "CALL", params: {}, currency: "USD" })[1]).toBe("  Resume run r1: CALL");
  });

  describe("resume card contract terms", () => {
    const resume = {
      accountId: "ROT90000002",
      runId: "r1",
      strategyId: "martingale",
      symbolName: "Volatility 100 Index",
      contractType: "CALL",
      currency: "USD",
    };
    const line = (extra: Record<string, unknown>, base: Record<string, unknown> = resume) =>
      resumeCard({ ...base, ...extra, params: {} } as Parameters<typeof resumeCard>[0])[1];

    test.each([
      [{ duration: { duration: 5, unit: "t" } }, "5 ticks"],
      [{ duration: { duration: 1, unit: "m" } }, "1 minute"],
      [{ duration: { duration: 5 } }, "Duration 5"],
      [{ duration: { duration: 0 } }, "Duration 0"],
      [{ barrier: "+5.00" }, "Barrier +5.00"],
      [{ barrier2: "-0.50" }, "Barrier 2 -0.50"],
      [{ multiplier: "100" }, "Multiplier x100"],
      [{ growthRate: "0.05" }, "Growth rate 0.05"],
      [{ takeProfit: "5" }, "Take profit 5 USD per contract"],
      [{ stopLoss: "3.50" }, "Stop loss 3.50 USD per contract"],
    ])("[AUTO-006] resume card shows %j as %s", (extra, text) => {
      expect(line(extra)).toBe(`  Resume run r1: martingale on Volatility 100 Index · CALL · ${text}`);
    });

    test("[AUTO-006] resume card shows every contract term in order after the duration, with the digits as sent", () => {
      expect(
        line({
          stopLoss: "3.50",
          takeProfit: "5",
          growthRate: "0.05",
          multiplier: "100",
          barrier2: "-0.50",
          barrier: "+0.50",
          duration: { duration: 1, unit: "m" },
        }),
      ).toBe(
        "  Resume run r1: martingale on Volatility 100 Index · CALL · 1 minute · Barrier +0.50 · Barrier 2 -0.50 · Multiplier x100 · Growth rate 0.05 · Take profit 5 USD per contract · Stop loss 3.50 USD per contract",
      );
    });

    test("[AUTO-006] resume card shows a duration with no unit in the duration's place", () => {
      expect(line({ duration: { duration: 5 }, barrier: "+0.50", takeProfit: "5" })).toBe(
        "  Resume run r1: martingale on Volatility 100 Index · CALL · Duration 5 · Barrier +0.50 · Take profit 5 USD per contract",
      );
    });

    test("[AUTO-006] resume card with contract terms keeps them apart from the strategy stops", () => {
      const card = resumeCard({ ...resume, takeProfit: "5", params: { stop_loss: "50.00", take_profit: "20" } });
      expect(card.slice(1, 3)).toEqual([
        "  Resume run r1: martingale on Volatility 100 Index · CALL · Take profit 5 USD per contract",
        "  Stops after a total loss of 50.00 USD or a total profit of 20 USD",
      ]);
    });

    test.each([
      [{ strategyId: undefined }, "  Resume run r1: on Volatility 100 Index · CALL · Barrier +5.00"],
      [{ symbolName: undefined }, "  Resume run r1: martingale · CALL · Barrier +5.00"],
      [{ contractType: undefined }, "  Resume run r1: martingale on Volatility 100 Index · Barrier +5.00"],
      [{ strategyId: undefined, symbolName: undefined, contractType: undefined }, "  Resume run r1: Barrier +5.00"],
    ])("[AUTO-006] resume card with %j missing and a term shows no stray separator", (missing, expected) => {
      expect(line({ barrier: "+5.00" }, { ...resume, ...missing })).toBe(expected);
    });

    test("[AUTO-006] resume card with no duration or contract terms is unchanged", () => {
      expect(line({})).toBe("  Resume run r1: martingale on Volatility 100 Index · CALL");
      expect(resumeCard({ accountId: "ROT90000002", runId: "r1", params: {}, currency: "USD" })[1]).toBe("  Resume run r1");
    });
  });

  describe("resumeCardTerms", () => {
    test("[AUTO-006] reads every duration and contract term from a run's contract template", () => {
      const template = parseReply(
        '{"underlying_symbol":"R_100","contract_type":"CALL","duration":1,"duration_unit":"m","barrier":"+0.50","barrier2":"-0.50","multiplier":100,"growth_rate":0.05,"limit_order":{"take_profit":5,"stop_loss":3.50},"currency":"USD"}',
      ) as Row;
      expect(resumeCardTerms(template)).toEqual({
        duration: { duration: 1, unit: "m" },
        barrier: "+0.50",
        barrier2: "-0.50",
        multiplier: "100",
        growthRate: "0.05",
        takeProfit: "5",
        stopLoss: "3.50",
      });
    });

    test("[AUTO-006] reads amounts sent as plain decimal strings", () => {
      expect(resumeCardTerms({ multiplier: "100", growth_rate: "0.05", limit_order: { take_profit: "5", stop_loss: "3.50" } })).toEqual({
        multiplier: "100",
        growthRate: "0.05",
        takeProfit: "5",
        stopLoss: "3.50",
      });
    });

    test("[AUTO-006] reads nothing from a template with no terms or with null terms", () => {
      expect(resumeCardTerms({ underlying_symbol: "R_100", contract_type: "CALL", currency: "USD" })).toEqual({});
      expect(
        resumeCardTerms({
          duration: null,
          duration_unit: null,
          barrier: null,
          barrier2: null,
          multiplier: null,
          growth_rate: null,
          limit_order: null,
        }),
      ).toEqual({});
      expect(resumeCardTerms({ limit_order: { take_profit: null, stop_loss: null } })).toEqual({});
      expect(resumeCardTerms({ limit_order: { take_profit: rawNumber("5"), stop_loss: null } })).toEqual({ takeProfit: "5" });
    });

    test.each([[{ duration: rawNumber("5") }], [{ duration: rawNumber("5"), duration_unit: null }]])(
      "[AUTO-006] reads a duration with no unit from %j as the number alone",
      (template) => {
        expect(resumeCardTerms(template)).toEqual({ duration: { duration: 5 } });
      },
    );

    test.each([[{ duration_unit: "t" }], [{ duration: null, duration_unit: "t" }]])(
      "[AUTO-006] reads no duration from %j, as a unit needs a duration",
      (template) => {
        expect(resumeCardTerms(template)).toEqual({});
      },
    );

    test.each([
      [{ duration: "5", duration_unit: "t" }],
      [{ duration: rawNumber("5.5"), duration_unit: "t" }],
      [{ duration: rawNumber("5e1"), duration_unit: "t" }],
      [{ duration: rawNumber("-1"), duration_unit: "t" }],
      [{ duration: rawNumber("1e21"), duration_unit: "t" }],
      [{ duration: rawNumber("9007199254740993"), duration_unit: "t" }],
      [{ duration: rawNumber("5"), duration_unit: "x" }],
      [{ duration: rawNumber("5"), duration_unit: "t\u001b[2K" }],
      [{ duration: rawNumber("5"), duration_unit: rawNumber("5") }],
      [{ barrier: "+0.50\u001b[2K" }],
      [{ barrier: rawNumber("5") }],
      [{ barrier2: "+0.50 on DEMO" }],
      [{ barrier2: "" }],
      [{ barrier: "1".repeat(21) }],
      [{ multiplier: "100 USD" }],
      [{ multiplier: rawNumber("1e2") }],
      [{ growth_rate: "-0.05" }],
      [{ growth_rate: "0.05\r" }],
      [{ limit_order: "5" }],
      [{ limit_order: [rawNumber("5")] }],
      [{ limit_order: { take_profit: "5 USD" } }],
      [{ limit_order: { stop_loss: rawNumber("5e1") } }],
      [{ limit_order: { stop_loss: { amount: rawNumber("5") } } }],
    ])("[AUTO-006] reads nothing from a template with the non-plain %j", (template) => {
      expect(resumeCardTerms(template as Row)).toBeUndefined();
    });

    test("[AUTO-006] reads nothing from a template when one term is non-plain beside plain ones", () => {
      expect(resumeCardTerms({ duration: rawNumber("5"), duration_unit: "t", barrier: "+0.50", multiplier: "100 USD" })).toBeUndefined();
    });

    test("[AUTO-006] keeps 0 as a duration and the digits of an amount without padding", () => {
      expect(
        resumeCardTerms({ duration: rawNumber("0"), duration_unit: "s", limit_order: { take_profit: rawNumber("5"), stop_loss: "3.50" } }),
      ).toEqual({
        duration: { duration: 0, unit: "s" },
        takeProfit: "5",
        stopLoss: "3.50",
      });
    });
  });
});

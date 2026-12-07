import type { TemplateOptions } from "./contract-options.js";
import type { Row } from "./output.js";
import { connect, isRow, request, type ApiContext, type Payload, type Reply } from "./public-api.js";
import { isRawNumber, PLAIN_DECIMAL, type JsonValue } from "./raw-json.js";
import { amountText, compareDecimals } from "./trade-safety.js";
import { escapeUnsafe, hasUnsafe } from "./unsafe-text.js";

/** A symbol or contract type as the API names it, such as `R_100` or `MULTUP`. */
export const SYMBOL = /^\w{1,64}$/;

/** A currency code, such as `USD`. */
export const CURRENCY = /^[A-Za-z0-9]{2,20}$/;

const SYMBOL_NAME_MAX = 64;
const DURATION_UNITS: Record<string, string> = { t: "tick", s: "second", m: "minute", h: "hour", d: "day" };
const RUN_GOES_ON = "This run keeps trading real money until it stops or you stop it.";

/** A plain decimal the user typed, with at least two decimal places by adding zeros: `12` as `12.00`, `12.5` as `12.50`. */
export function userAmount(amount: string): string {
  const [whole, fraction = ""] = amount.split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}

/** A duration as words, such as `5 ticks` or `1 minute`. */
export function durationText({ duration, unit }: { duration: number; unit: string }): string {
  const word = DURATION_UNITS[unit] ?? unit;
  return `${duration} ${word}${duration === 1 ? "" : "s"}`;
}

/** A profit or loss with `+` when it is above zero and its `-` when below; undefined when it isn't a plain decimal. */
export function signedProfit(profit: string): string | undefined {
  const negative = profit.startsWith("-");
  const digits = negative ? profit.slice(1) : profit;
  if (!PLAIN_DECIMAL.test(digits)) return undefined;
  if (negative || /^0(\.0+)?$/.test(digits)) return profit;
  return `+${profit}`;
}

/** `a` less `b`, exact on the digits of two plain decimals, keeping the longer fraction. */
export function subtractDecimals(a: string, b: string): string {
  const [aWhole = "", aFraction = ""] = a.split(".");
  const [bWhole = "", bFraction = ""] = b.split(".");
  const scale = Math.max(aFraction.length, bFraction.length);
  const difference = BigInt(aWhole + aFraction.padEnd(scale, "0")) - BigInt(bWhole + bFraction.padEnd(scale, "0"));
  const sign = difference < 0n ? "-" : "";
  const digits = (difference < 0n ? -difference : difference).toString().padStart(scale + 1, "0");
  return scale === 0 ? `${sign}${digits}` : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** `value` when it is a string that matches `pattern`. */
export function plainText(value: JsonValue | undefined, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/** The digits of a string or number amount that is a plain decimal. */
export function plainAmount(value: JsonValue | undefined): string | undefined {
  const digits = amountText(value);
  return digits !== undefined && PLAIN_DECIMAL.test(digits) ? digits : undefined;
}

/** `value` parsed by `parse` when it is present and plain; `{ ok: true }` with no value when it is absent or null; `{ ok: false }` otherwise. */
export function plainOrAbsent<T>(
  value: JsonValue | undefined,
  parse: (value: JsonValue | undefined) => T | undefined,
): { ok: true; value: T | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  const parsed = parse(value);
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

/** The number of a raw JSON number that is a non-negative whole number the CLI can show exactly. */
export function plainInteger(value: JsonValue | undefined): number | undefined {
  if (!isRawNumber(value) || !/^(0|[1-9]\d*)$/.test(value.rawJSON)) return undefined;
  const integer = Number(value.rawJSON);
  return Number.isSafeInteger(integer) ? integer : undefined;
}

/** Sends `active_symbols` on its own connection, which `signal` closes when it aborts. */
async function activeSymbols(context: ApiContext, signal: AbortSignal): Promise<Reply> {
  const connection = connect(context);
  const close = () => connection.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    return await connection.request({ active_symbols: "brief" });
  } finally {
    signal.removeEventListener("abort", close);
    connection.close();
  }
}

/** The symbol's name from `active_symbols` on the public WebSocket, or the symbol when the name can't be found or isn't plain; `signal` stops the lookup. */
export async function symbolName(context: ApiContext, symbol: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return symbol;
  let rows: JsonValue | undefined;
  try {
    rows = (await (signal === undefined ? request(context, { active_symbols: "brief" }) : activeSymbols(context, signal))).active_symbols;
  } catch {
    return symbol;
  }
  const row = Array.isArray(rows) ? rows.find((each) => isRow(each) && each.underlying_symbol === symbol) : undefined;
  const name = isRow(row) ? row.underlying_symbol_name : undefined;
  return typeof name === "string" && name !== "" && name.length <= SYMBOL_NAME_MAX && !hasUnsafe(name) ? name : symbol;
}

function heading(accountId: string): string {
  return `REAL MONEY · Account ${accountId}`;
}

function detail(line: string): string {
  return `  ${line}`;
}

export interface BuyCard {
  accountId: string;
  contractType: string;
  symbolName: string;
  askPrice: string;
  payout?: string;
  currency: string;
  multiplier?: string;
  dealCancellation?: string;
  /** The proposal's plain `cancellation.ask_price`, which `askPrice` includes. */
  cancellationFee?: string;
  duration?: { duration: number; unit: string };
  barrier?: string;
  barrier2?: string;
  growthRate?: string;
  takeProfit?: string;
  stopLoss?: string;
}

/** The stake without the deal cancellation fee, when there is one to split and both amounts are plain. */
function stakeWithoutFee({ askPrice, dealCancellation, cancellationFee }: BuyCard): string | undefined {
  if (dealCancellation === undefined || cancellationFee === undefined || !PLAIN_DECIMAL.test(askPrice)) return undefined;
  const stake = subtractDecimals(askPrice, cancellationFee);
  return stake.startsWith("-") ? undefined : stake;
}

export function buyCard(card: BuyCard): string[] {
  const { currency, askPrice } = card;
  const stake = stakeWithoutFee(card);
  const fee = stake === undefined ? "" : ` (fee ${card.cancellationFee} ${currency})`;
  const details = [
    ...(card.payout !== undefined && !/^0(\.0+)?$/.test(card.payout) ? [`Payout ${card.payout} ${currency}`] : []),
    ...(card.multiplier !== undefined ? [`Multiplier x${card.multiplier}`] : []),
    ...(card.dealCancellation !== undefined ? [`Deal cancellation ${card.dealCancellation}${fee}`] : []),
    ...(card.duration !== undefined ? [durationText(card.duration)] : []),
    ...(card.barrier !== undefined ? [`Barrier ${card.barrier}`] : []),
    ...(card.barrier2 !== undefined ? [`Barrier 2 ${card.barrier2}`] : []),
    ...(card.growthRate !== undefined ? [`Growth rate ${card.growthRate}`] : []),
    ...(card.takeProfit !== undefined ? [`Take profit ${card.takeProfit} ${currency}`] : []),
    ...(card.stopLoss !== undefined ? [`Stop loss ${card.stopLoss} ${currency}`] : []),
  ];
  const unsplit = stake === undefined && card.dealCancellation !== undefined;
  let loss = "your stake and the deal cancellation fee";
  if (unsplit) loss = "your stake and any deal cancellation fee";
  else if (stake === undefined) loss = "your full stake";
  return [
    heading(card.accountId),
    detail(`Buy ${card.contractType} on ${card.symbolName}`),
    detail([`${unsplit ? "Price" : "Stake"} ${stake ?? askPrice} ${currency}`, ...details].join(" · ")),
    detail(`Maximum loss: ${askPrice} ${currency} (${loss})`),
    "Place this trade with real money? (y/N)",
  ];
}

/** The contract a sell, cancel or update card names; a value left undefined wasn't plain and is left out. */
export interface ContractCard {
  accountId: string;
  contractId: string;
  contractType?: string;
  symbolName?: string;
  currency: string;
}

/** `<verb> contract <id>: <contract_type> on <symbol name>`, leaving out `: <contract_type> on <symbol name>` with no contract type. */
function contractLine(verb: string, { contractId, contractType, symbolName }: ContractCard): string {
  if (contractType === undefined) return detail(`${verb} contract ${contractId}`);
  return detail(`${verb} contract ${contractId}: ${contractType}${symbolName === undefined ? "" : ` on ${symbolName}`}`);
}

/** Why a contract can't be sold right now: its deal cancellation is running, or another reason. */
export type Unsellable = "deal-cancellation" | "other";

const UNSELLABLE: Record<Unsellable, string> = {
  "deal-cancellation": "Sell is available once your contract is worth more than your stake.",
  other: "You can't sell this contract right now.",
};

/** A sell card: `minPrice` shows the lowest price, otherwise the market price; `priceIgnored` adds a note that `--price` doesn't apply; `unsellable` leaves out `You get` and ends with a plain line in place of the question. */
export function sellCard(
  card: ContractCard & { bidPrice?: string; profit?: string; minPrice?: string; priceIgnored?: boolean; unsellable?: Unsellable },
): string[] {
  const { currency } = card;
  let price: string | undefined;
  if (card.minPrice !== undefined) {
    price = `You get: at least ${userAmount(card.minPrice)} ${currency}`;
  } else {
    const parts = [
      ...(card.bidPrice !== undefined && card.unsellable === undefined ? [`You get: about ${card.bidPrice} ${currency} (market price)`] : []),
      ...(card.profit !== undefined ? [`Profit or loss: ${card.profit} ${currency}`] : []),
    ];
    if (parts.length > 0) price = parts.join(" · ");
  }
  return [
    heading(card.accountId),
    contractLine("Sell", card),
    ...(price === undefined ? [] : [detail(price)]),
    ...(card.priceIgnored === true ? [detail("--price doesn't apply to this contract type: it sells at the market price.")] : []),
    card.unsellable === undefined ? "Sell this contract with real money? (y/N)" : UNSELLABLE[card.unsellable],
  ];
}

/** A cancel card; the stake line needs both `buyPrice` and the deal cancellation `fee`; `timeLeft` adds the time left to cancel. */
export function cancelCard(card: ContractCard & { buyPrice?: string; fee?: string; timeLeft?: string }): string[] {
  const { buyPrice, fee } = card;
  const stake = buyPrice === undefined || fee === undefined ? undefined : subtractDecimals(buyPrice, fee);
  const shown = stake !== undefined && !stake.startsWith("-");
  return [
    heading(card.accountId),
    contractLine("Cancel", card),
    ...(shown ? [detail(`Deal cancellation returns your stake: ${stake} ${card.currency}`)] : []),
    ...(card.timeLeft !== undefined ? [detail(`Cancel: ${card.timeLeft} left`)] : []),
    "Cancel this contract? (y/N)",
  ];
}

/** The time left to cancel as `mm:ss`: `cancellation.date_expiry` less the server's `current_spot_time`, floored at `00:00`; undefined unless both are plain integers. */
export function cancelTimeLeft(contract: { cancellation?: JsonValue; current_spot_time?: JsonValue }): string | undefined {
  const { cancellation } = contract;
  const expiry = isRow(cancellation) ? plainInteger(cancellation.date_expiry) : undefined;
  const now = plainInteger(contract.current_spot_time);
  if (expiry === undefined || now === undefined) return undefined;
  const left = Math.max(0, expiry - now);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.floor(left / 60))}:${two(left % 60)}`;
}

/** An update card; a limit is an amount the user typed, `false` to remove it, or undefined when it isn't changed. */
export function updateCard(card: ContractCard & { takeProfit?: string | false; stopLoss?: string | false }): string[] {
  const change = (label: string, value: string | false) => `${label}: ${value === false ? "removed" : `${userAmount(value)} ${card.currency}`}`;
  const changes = [
    ...(card.takeProfit !== undefined ? [change("Take profit", card.takeProfit)] : []),
    ...(card.stopLoss !== undefined ? [change("Stop loss", card.stopLoss)] : []),
  ];
  return [heading(card.accountId), contractLine("Update", card), detail(changes.join(" · ")), "Update this contract? (y/N)"];
}

/** A run parameter's amount and currency; an amount under a `typed` key gets two decimal places, any other keeps its digits. */
function runAmount(params: Payload, key: string, currency: string, typed: readonly string[]): string | undefined {
  const value = params[key];
  const digits = plainAmount(value);
  if (digits !== undefined) return `${typed.includes(key) ? userAmount(digits) : digits} ${currency}`;
  return isRawNumber(value) ? `${value.rawJSON} ${currency}` : undefined;
}

/** The stakes and stops lines of a run card. */
function runLines(params: Payload, currency: string, typed: readonly string[], always: boolean): string[] {
  const initial = runAmount(params, "initial_stake", currency, typed);
  const max = runAmount(params, "max_stake", currency, typed);
  let stakes: string | undefined;
  if (initial !== undefined && max !== undefined) stakes = `Stake from ${initial} up to ${max} per contract`;
  else if (max !== undefined) stakes = `Stake up to ${max} per contract`;
  else if (params.max_stake != null) stakes = initial === undefined ? undefined : `Stake from ${initial} per contract`;
  else if (initial !== undefined) stakes = `Stake from ${initial}, with no cap per contract`;
  else if (always) stakes = "No cap on the stake per contract";
  const loss = runAmount(params, "stop_loss", currency, typed);
  const profit = runAmount(params, "take_profit", currency, typed);
  const stops = [...(loss !== undefined ? [`a total loss of ${loss}`] : []), ...(profit !== undefined ? [`a total profit of ${profit}`] : [])];
  return [...(stakes === undefined ? [] : [detail(stakes)]), ...(stops.length === 0 ? [] : [detail(`Stops after ${stops.join(" or ")}`)])];
}

const RUN_LINE_KEYS = ["initial_stake", "max_stake", "stop_loss", "take_profit"];
const PARAM_ORDER = ["multiplier", "unit", "max_contracts"];

/** A parameter's value as sent, safe to print: exact digits for a number, JSON for text, an object or an array. */
function paramValue(value: JsonValue): string {
  if (isRawNumber(value)) return value.rawJSON;
  return typeof value === "string" || (typeof value === "object" && value !== null) ? escapeUnsafe(JSON.stringify(value)) : String(value);
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The line for one strategy parameter, in words when `multiplier`, `unit` or `max_contracts` fits its rule, otherwise `name: value`, with a name that isn't a plain identifier written as JSON. */
function paramLine(name: string, params: Payload, currency: string, typed: readonly string[]): string {
  const value = params[name] as JsonValue;
  const text = isRawNumber(value) || typeof value === "string" ? amountText(value) : undefined;
  const above = (floor: string) => text !== undefined && PLAIN_DECIMAL.test(text) && compareDecimals(text, floor) > 0;
  if (name === "multiplier" && above("1")) return `Stake grows x${text} after a loss`;
  const unit = name === "unit" && above("0") ? runAmount(params, name, currency, typed) : undefined;
  if (unit !== undefined) return `Stake increases by ${unit} after a loss, decreases after a win`;
  if (name === "max_contracts" && text !== undefined && /^[1-9]\d*$/.test(text)) return text === "1" ? "Up to 1 contract" : `Up to ${text} contracts`;
  const label = name === "multiplier" ? "Stake multiplier after a loss" : PLAIN_NAME.test(name) ? name : escapeUnsafe(JSON.stringify(name));
  return `${label}: ${paramValue(value)}`;
}

/** The lines for every strategy parameter a start sends that the stakes and stops lines don't show, `multiplier`, `unit` and `max_contracts` first. */
function strategyParamLines(params: Payload, currency: string, typed: readonly string[]): string[] {
  const shownByRunLines = (name: string) =>
    RUN_LINE_KEYS.includes(name) && (params[name] === null || runAmount(params, name, currency, typed) !== undefined);
  const names = Object.keys(params).filter((name) => params[name] !== undefined && !shownByRunLines(name));
  const ordered = [...PARAM_ORDER.filter((name) => names.includes(name)), ...names.filter((name) => !PARAM_ORDER.includes(name))];
  return ordered.map((name) => detail(paramLine(name, params, currency, typed)));
}

/** The contract terms a start card shows beyond the duration, as typed. */
export interface StartCardTerms {
  barrier?: string;
  barrier2?: string;
  multiplier?: string;
  growthRate?: string;
  takeProfit?: string;
  stopLoss?: string;
}

/** The start card's contract terms from a run's contract options, only those present. */
export function startCardTerms(options: TemplateOptions): StartCardTerms {
  return {
    ...(options.barrier !== undefined && { barrier: options.barrier }),
    ...(options.barrier2 !== undefined && { barrier2: options.barrier2 }),
    ...(options.multiplier !== undefined && { multiplier: options.multiplier.rawJSON }),
    ...(options.growthRate !== undefined && { growthRate: options.growthRate.rawJSON }),
    ...(options.takeProfit !== undefined && { takeProfit: options.takeProfit.rawJSON }),
    ...(options.stopLoss !== undefined && { stopLoss: options.stopLoss.rawJSON }),
  };
}

/** A barrier as the `auto_start` schema allows it, such as `+0.50`. */
export const BARRIER = /^(?=.{1,20}$)[+-]?[0-9]+\.?[0-9]*$/;

/** A duration a card shows; a paused run's template can hold one with no unit. */
export interface CardDuration {
  duration: number;
  unit?: string;
}

/** The duration and contract terms a resume card shows. */
export type ResumeCardTerms = StartCardTerms & { duration?: CardDuration };

/** A duration unit as `auto_start` takes it: one of the keys of `DURATION_UNITS`. */
function plainUnit(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && Object.hasOwn(DURATION_UNITS, value) ? value : undefined;
}

/** The duration and contract terms a card shows after the contract type, in the order of a start card. */
function runTerms(card: StartCardTerms & { duration?: CardDuration; currency: string }): string[] {
  const { duration } = card;
  return [
    ...(duration === undefined
      ? []
      : [duration.unit === undefined ? `Duration ${duration.duration}` : durationText({ ...duration, unit: duration.unit })]),
    ...(card.barrier !== undefined ? [`Barrier ${card.barrier}`] : []),
    ...(card.barrier2 !== undefined ? [`Barrier 2 ${card.barrier2}`] : []),
    ...(card.multiplier !== undefined ? [`Multiplier x${card.multiplier}`] : []),
    ...(card.growthRate !== undefined ? [`Growth rate ${card.growthRate}`] : []),
    ...(card.takeProfit !== undefined ? [`Take profit ${card.takeProfit} ${card.currency} per contract`] : []),
    ...(card.stopLoss !== undefined ? [`Stop loss ${card.stopLoss} ${card.currency} per contract`] : []),
  ];
}

/** The resume card's duration and contract terms from a run's `contract_template`, only those present; undefined when a present, non-null term isn't plain. */
export function resumeCardTerms(template: Row): ResumeCardTerms | undefined {
  const limits = template.limit_order ?? {};
  if (!isRow(limits)) return undefined;
  const duration = plainOrAbsent(template.duration, plainInteger);
  const unit = plainOrAbsent(template.duration_unit, plainUnit);
  const barrier = plainOrAbsent(template.barrier, (value) => plainText(value, BARRIER));
  const barrier2 = plainOrAbsent(template.barrier2, (value) => plainText(value, BARRIER));
  const multiplier = plainOrAbsent(template.multiplier, plainAmount);
  const growthRate = plainOrAbsent(template.growth_rate, plainAmount);
  const takeProfit = plainOrAbsent(limits.take_profit, plainAmount);
  const stopLoss = plainOrAbsent(limits.stop_loss, plainAmount);
  if (!duration.ok || !unit.ok || !barrier.ok || !barrier2.ok || !multiplier.ok || !growthRate.ok || !takeProfit.ok || !stopLoss.ok) return undefined;
  return {
    ...(duration.value !== undefined && { duration: { duration: duration.value, ...(unit.value !== undefined && { unit: unit.value }) } }),
    ...(barrier.value !== undefined && { barrier: barrier.value }),
    ...(barrier2.value !== undefined && { barrier2: barrier2.value }),
    ...(multiplier.value !== undefined && { multiplier: multiplier.value }),
    ...(growthRate.value !== undefined && { growthRate: growthRate.value }),
    ...(takeProfit.value !== undefined && { takeProfit: takeProfit.value }),
    ...(stopLoss.value !== undefined && { stopLoss: stopLoss.value }),
  };
}

/** A start card; `typed` names the parameters the user gave, as against those filled in from the settings. */
export function startCard(
  card: StartCardTerms & {
    accountId: string;
    strategyId: string;
    symbolName: string;
    contractType: string;
    duration?: CardDuration & { unit: string };
    params: Payload;
    typed: readonly string[];
    currency: string;
  },
): string[] {
  return [
    heading(card.accountId),
    detail([`Start ${card.strategyId} on ${card.symbolName}`, card.contractType, ...runTerms(card)].join(" · ")),
    ...runLines(card.params, card.currency, card.typed, true),
    ...strategyParamLines(card.params, card.currency, card.typed),
    RUN_GOES_ON,
    "Start this run with real money? (y/N)",
  ];
}

/** A resume card from the paused run's values; a value left undefined isn't in the run and is left out. */
export function resumeCard(
  card: StartCardTerms & {
    accountId: string;
    runId: string;
    strategyId?: string;
    symbolName?: string;
    contractType?: string;
    duration?: CardDuration;
    params: Payload;
    currency: string;
  },
): string[] {
  const named = [card.strategyId, card.symbolName === undefined ? undefined : `on ${card.symbolName}`].filter((part) => part !== undefined).join(" ");
  const parts = [named === "" ? undefined : named, card.contractType, ...runTerms(card)].filter((part) => part !== undefined);
  return [
    heading(card.accountId),
    detail(parts.length === 0 ? `Resume run ${card.runId}` : `Resume run ${card.runId}: ${parts.join(" · ")}`),
    ...runLines(card.params, card.currency, [], false),
    RUN_GOES_ON,
    `Stop it any time: deriv auto stop ${card.runId}`,
    "Resume this run with real money? (y/N)",
  ];
}

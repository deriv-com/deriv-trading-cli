import { InvalidArgumentError, Option, type Command } from "commander";
import type { TradeSettings } from "./account-config.js";
import { NOTHING_TRADED, nothingTraded, sendInterruptible, withSession, type AccountSession } from "./account-session.js";
import { signedInAccount, withAccount, type Account, type GlobalOptions } from "./accounts.js";
import type { CommandDeps } from "./command-deps.js";
import {
  addBuyOptions,
  addContractOptions,
  buyFields,
  checkContractOptions,
  contractPayload,
  isMultipliers,
  parseDecimal,
  sellsAtMarketPrice,
  type BuyContractOptions,
  type ContractOptions,
  withContractsHint,
} from "./contract-options.js";
import type { FoundCredential } from "./credentials.js";
import { CliError, usage } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { streamWriter, writeData, type Row } from "./output.js";
import { isRow, toRow, toRows, unreadableReply, type Payload, type Reply } from "./public-api.js";
import { isRawNumber, rawNumber, type JsonValue, type RawNumber } from "./raw-json.js";
import {
  buyCard,
  cancelCard,
  cancelTimeLeft,
  CURRENCY,
  plainAmount,
  plainText,
  sellCard,
  signedProfit,
  subtractDecimals,
  SYMBOL,
  symbolName,
  updateCard,
  type ContractCard,
  type Unsellable,
} from "./real-money-card.js";
import type { LiveCard } from "./prompts.js";
import { afterDone } from "./secrets.js";
import {
  cancel,
  checkStake,
  compareDecimals,
  CONFIG_LIST,
  confirmCard,
  confirmLive,
  preflight,
  refusalReason,
  SAFETY_HELP,
  type Gate,
} from "./trade-safety.js";
import { readSettingsForgettingYes, warnYesOnce } from "./yes-warning.js";

interface BuyOptions extends ContractOptions, BuyContractOptions {
  dealCancellation?: string;
  dryRun?: boolean;
  yes?: boolean;
}

interface UpdateOptions {
  takeProfit?: RawNumber | false;
  stopLoss?: RawNumber | false;
  history?: boolean;
  yes?: boolean;
}

/** What a money-moving command sends and the card it shows first on a real account (empty when it doesn't ask), or a question that returns what to send, what to stop once it is sent and the checks before sending (the stream's API error after Enter, and the settings read just before sending); and the record it prints. */
type MoneyMove = { print(reply: Reply): Row } & (
  { card: string[]; payload: Payload; check?(settings: TradeSettings): void } | { confirm(): Promise<Confirmed> }
);

/** The answer to a live card: what to send, what to stop once it is sent, the check to run right before sending (it throws when the stream sent an API error after Enter), and a check of the settings read just before sending. */
interface Confirmed {
  payload: Payload;
  stop(): void;
  beforeSend(): void;
  check?(settings: TradeSettings): void;
}

/** A live card's stream: what to subscribe to, how to read each update (throwing the command's error), and what to send for the update shown at Enter. */
interface LiveQuestion<T> {
  subscribe: Payload;
  read(reply: Reply): T;
  card(value: T): readonly string[];
  /** False while the update can't be answered: the card's last line is then a plain line and Enter does nothing. Default: true. */
  answerable?(value: T): boolean;
  /** Run on the first update. */
  check?(value: T): void;
  /** Awaited after the first update and before the card is first shown. */
  ready?: Promise<void>;
  payload(value: T): Payload;
}

/** One quote: its proposal record, the ID to buy and the price. */
interface Quote {
  proposal: Row;
  id: string;
  askPrice: RawNumber;
}

const TRADE_UNKNOWN_OUTCOME = "The trade may have gone through: run `deriv portfolio` or `deriv statement` to check.";
const LIMIT_OPTIONS = ["take-profit", "no-take-profit", "stop-loss", "no-stop-loss"];
/** The fields `trade watch` shows in a table, in order. */
const WATCH_FIELDS = [
  "account_id",
  "account_type",
  "contract_id",
  "status",
  "currency",
  "buy_price",
  "bid_price",
  "profit",
  "profit_percentage",
  "current_spot",
  "current_spot_time",
  "entry_spot",
  "barrier",
  "high_barrier",
  "low_barrier",
  "current_spot_high_barrier",
  "current_spot_low_barrier",
  "growth_rate",
  "tick_count",
  "tick_passed",
  "limit_order",
  "cancellation",
  "exit_spot",
  "exit_spot_time",
  "sell_time",
  "is_valid_to_sell",
  "validation_error",
  "sell_price",
];

export function addTradeCommand(program: Command, { io, format, context }: CommandDeps): void {
  const { auth } = context;
  const group = program.command("trade").description("Buy, sell, cancel, update, and watch contracts. Default: your demo account.");

  const begin = (command: Command) => signedInAccount(auth, io.stderr, context.timeoutMs, command.optsWithGlobals<GlobalOptions>().account);

  /** Runs a money-moving command on the chosen account: the safety checks, `prepare` on the session, the question when asked, and one request. */
  async function moveMoney(
    { credential, account }: { credential: FoundCredential; account: Account },
    yes: boolean | undefined,
    prepare: (session: AccountSession, gate: Gate) => Promise<MoneyMove>,
  ): Promise<void> {
    const gateFor = () => preflight({ account, yes: yes === true, settingsFor: () => readSettingsForgettingYes(auth), terminal: auth.terminal });
    const gate = gateFor();
    await withSession(context, credential, account, io.stderr, async (session) => {
      const move = await prepare(session, gate);
      let payload: Payload;
      let stop = () => {};
      let beforeSend = () => {};
      let check: Confirmed["check"];
      if ("confirm" in move) {
        ({ payload, stop, beforeSend, check } = await move.confirm());
      } else {
        if (gate.ask) await confirmFixed(session, move.card);
        ({ payload, check } = move);
      }
      let reply: Reply;
      try {
        beforeSend();
        const latest = gateFor();
        if (latest.settings) check?.(latest.settings);
        if (latest.settings) warnYesOnce(auth, latest.settings, account.id, yes === true, io.stderr);
        reply = await sendInterruptible(context, session, payload, { unknown: TRADE_UNKNOWN_OUTCOME, nothing: NOTHING_TRADED });
      } finally {
        stop();
      }
      let record: Row;
      try {
        record = move.print(reply);
      } catch {
        throw new CliError(
          ExitCode.Unexpected,
          "The trade went through, but the CLI can't read the Deriv API's reply. Run `deriv portfolio` or `deriv statement` to see it.",
        );
      }
      afterDone(
        () => writeData(withAccount(account, record), format, io.stdout),
        "The trade went through, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv portfolio` or `deriv statement` to see it.\n",
        io.stderr,
      );
    });
  }

  async function confirmFixed(session: AccountSession, card: readonly string[]): Promise<void> {
    const prompt = new AbortController();
    let remove = () => {};
    const expired = new Promise<never>((_resolve, reject) => {
      remove = session.onExpiry((error) => {
        reject(nothingTraded(error));
        prompt.abort();
      });
    });
    try {
      if (prompt.signal.aborted) return await expired;
      await Promise.race([expired, confirmCard(auth.prompts, io.stderr, card, undefined, prompt.signal)]);
    } finally {
      remove();
    }
  }

  /** The contract check before asking: the contract's record, or exit 1 when the API doesn't return it or it has already closed. */
  async function openContract(session: AccountSession, contractId: RawNumber, account: Account): Promise<Row> {
    const reply = await session.request({ proposal_open_contract: 1, contract_id: contractId });
    let contract: Row;
    try {
      contract = replyRecord(reply, "proposal_open_contract");
    } catch (error) {
      throw nothingTraded(error);
    }
    if (contract.contract_id === undefined) throw new CliError(ExitCode.Unexpected, `${noContract(contractId, account)}, so nothing was sent.`);
    if (!isRaw(contract.contract_id, contractId.rawJSON)) throw nothingTraded(unreadableReply());
    if (isRaw(contract.is_sold, "1")) throw closed(contractId);
    return contract;
  }

  /** The contract a sell, cancel or update card names, leaving out each value from the contract check that isn't plain; exit 1 with no plain currency. */
  async function contractCard(contract: Row, contractId: RawNumber, account: Account): Promise<ContractCard> {
    const contractType = plainText(contract.contract_type, SYMBOL);
    const symbol = plainText(contract.underlying_symbol, SYMBOL);
    const currency = plainText(contract.currency, CURRENCY) ?? plainText(account.record.currency, CURRENCY);
    if (currency === undefined) throw unreadableReply();
    return {
      accountId: account.id,
      contractId: contractId.rawJSON,
      ...(contractType !== undefined && { contractType }),
      ...(contractType !== undefined && symbol !== undefined && { symbolName: await symbolName(context, symbol) }),
      currency,
    };
  }

  /** Streams `subscribe` under a live card until the answer; on yes, returns the request for the update shown at Enter, the stop for the stream, still open, the check that fails on an API error the stream sent after Enter, and the update shown. */
  async function confirmStreaming<T>(session: AccountSession, live: LiveQuestion<T>): Promise<Confirmed & { value: T }> {
    const stream = new AbortController();
    const question = new AbortController();
    let latest: T | undefined;
    let shown: T | undefined;
    let failure: { error: unknown } | undefined;
    let showing = false;
    let answered = false;
    let streamError: CliError | undefined;
    let kept = false;
    let lines: readonly string[] = [];
    let answerable = true;
    const listeners = new Set<(lines: readonly string[]) => void>();
    let stopInterrupt = () => {};
    let interrupt: (error: unknown) => void = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => (interrupt = reject));
    interrupted.catch(() => {});
    const answer = () => {
      answered = true;
    };
    const show = (value: T) => {
      shown = value;
      lines = live.card(value);
      answerable = live.answerable?.(value) ?? true;
    };
    const card: LiveCard = {
      get lines() {
        return lines;
      },
      get answerable() {
        return answerable;
      },
      onChange: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
      answer,
    };
    let arrived = () => {};
    const firstUpdate = new Promise<void>((resolve) => (arrived = resolve));
    const current = () => {
      if (latest === undefined) throw unreadableReply();
      return latest;
    };
    const beforeSend = () => {
      if (streamError !== undefined) throw nothingTraded(streamError);
    };
    try {
      stopInterrupt = context.onInterrupt(() => {
        if (answered) interrupt(cancel(`Cancelled. ${NOTHING_TRADED}`));
        else stream.abort();
      });
      const streaming = session.subscribe(
        live.subscribe,
        (reply) => {
          if (answered) return;
          try {
            latest = live.read(reply);
          } catch (error) {
            failure = { error };
            stream.abort();
            return;
          }
          arrived();
          if (!showing) return;
          show(latest);
          for (const listener of listeners) listener(lines);
        },
        { signal: stream.signal, firstReplyTimeoutMs: context.timeoutMs, interruptible: false, reportExpiry: true },
      );
      const pending = new Promise<never>(() => {});
      const ended = streaming.then(
        () => {
          if (answered) return pending;
          throw failure === undefined ? cancel(`Cancelled. ${NOTHING_TRADED}`) : failure.error;
        },
        (error: unknown) => {
          if (answered) {
            if (error instanceof CliError && error.code === "api_error") streamError ??= error;
            return pending;
          }
          throw nothingTraded(error);
        },
      );
      ended.catch(() => {});
      await Promise.race([firstUpdate, ended]);
      live.check?.(current());
      if (live.ready !== undefined) await Promise.race([live.ready, ended]);
      showing = true;
      show(current());
      await Promise.race([confirmLive(auth.prompts, card, question.signal), ended, interrupted]);
      answer();
      beforeSend();
      if (shown === undefined) throw unreadableReply();
      const payload = live.payload(shown);
      kept = true;
      return { payload, stop: () => stream.abort(), beforeSend, value: shown };
    } finally {
      stopInterrupt();
      question.abort();
      if (!kept) stream.abort();
    }
  }

  const buy = group
    .command("buy")
    .summary("Buy a contract. Use --dry-run to see the price first.")
    .description(`Buy a contract. Use --dry-run to see the price first.\n\n${SAFETY_HELP}`)
    .argument("<symbol>", "Symbol, such as R_100.");
  addBuyOptions(addContractOptions(buy), {
    takeProfit: "Take profit amount.",
    stopLoss: "Stop loss amount.",
  })
    .addOption(new Option("--deal-cancellation <period>", "Deal cancellation period, for Multipliers.").choices(["5m", "10m", "15m", "30m", "60m"]))
    .option("--dry-run", "Show the price and don't buy.")
    .option("--yes", "Don't ask before a real-account trade. allow_real_with_yes set to false, or to a list without this account, turns this off.")
    .action((symbol: string, options: BuyOptions, command: Command) =>
      buyAction(symbol, options, command).catch((error: unknown) => {
        throw withContractsHint(error);
      }),
    );

  async function buyAction(symbol: string, options: BuyOptions, command: Command): Promise<void> {
    checkContractOptions(options);
    if (options.dealCancellation !== undefined && !isMultipliers(options.type)) throw usage("--deal-cancellation works with Multipliers only.");
    const { credential, account } = await begin(command);
    const { currency } = account.record;
    if (typeof currency !== "string") throw unreadableReply();
    const proposalPayload: Payload = {
      ...contractPayload(symbol, options, currency),
      ...buyFields(options),
      ...(options.dealCancellation !== undefined && { cancellation: options.dealCancellation }),
    };
    if (options.dryRun) {
      let refusal: string | undefined;
      let gate: Gate | undefined;
      try {
        gate = preflight({ account, yes: options.yes === true, settingsFor: () => readSettingsForgettingYes(auth), terminal: auth.terminal });
      } catch (error) {
        refusal = refusalReason(error);
      }
      await withSession(context, credential, account, io.stderr, async (session) => {
        const proposal = replyRecord(await session.request(proposalPayload), "proposal");
        writeData(withAccount(account, proposal), format, io.stdout);
        if (gate?.settings && isRawNumber(proposal.ask_price)) {
          try {
            checkStake(proposal.ask_price, currency, gate.settings);
          } catch (error) {
            refusal = refusalReason(error);
          }
        }
      });
      if (refusal !== undefined) {
        io.stderr.write(`Note: without --dry-run, this buy would be refused: ${refusal}. ${CONFIG_LIST}\n`);
      }
      return;
    }
    const card = (quote: Quote, name: string) => {
      const paid = plainAmount(quote.proposal.payout);
      const { cancellation } = quote.proposal;
      const fee = isRow(cancellation) ? plainAmount(cancellation.ask_price) : undefined;
      return buyCard({
        accountId: account.id,
        contractType: options.type,
        symbolName: name,
        askPrice: quote.askPrice.rawJSON,
        currency,
        ...(paid !== undefined && { payout: paid }),
        ...(options.multiplier !== undefined && { multiplier: options.multiplier.rawJSON }),
        ...(options.dealCancellation !== undefined && { dealCancellation: options.dealCancellation }),
        ...(fee !== undefined && { cancellationFee: fee }),
        ...(options.duration !== undefined && { duration: options.duration }),
        ...(options.barrier !== undefined && { barrier: options.barrier }),
        ...(options.barrier2 !== undefined && { barrier2: options.barrier2 }),
        ...(options.growthRate !== undefined && { growthRate: options.growthRate.rawJSON }),
        ...(options.takeProfit !== undefined && { takeProfit: options.takeProfit.rawJSON }),
        ...(options.stopLoss !== undefined && { stopLoss: options.stopLoss.rawJSON }),
      });
    };

    /** Streams quotes under the buy card until the answer; on yes, returns the `buy` for the quote shown at Enter, the stop for the stream, still open, and the checks before sending. */
    const liveBuy = async (session: AccountSession, settings: TradeSettings): Promise<Confirmed> => {
      const lookup = new AbortController();
      let name = symbol;
      try {
        const { value, ...confirmed } = await confirmStreaming(session, {
          subscribe: { ...proposalPayload },
          read: readQuote,
          ready: symbolName(context, symbol, lookup.signal).then((found) => void (name = found)),
          card: (quote) => card(quote, name),
          check: (quote) => checkStake(quote.askPrice, currency, settings),
          payload: ({ id, askPrice }) => ({ buy: id, price: askPrice }),
        });
        return { ...confirmed, check: (fresh) => checkStake(value.askPrice, currency, fresh) };
      } finally {
        lookup.abort();
      }
    };

    await moveMoney({ credential, account }, options.yes, async (session, gate) => {
      const print = (reply: Reply) => replyRecord(reply, "buy");
      if (gate.ask) {
        if (!CURRENCY.test(currency) || gate.settings === undefined) throw unreadableReply();
        const { settings } = gate;
        return { confirm: () => liveBuy(session, settings), print };
      }
      const { id, askPrice } = readQuote(await session.request(proposalPayload));
      return { card: [], payload: { buy: id, price: askPrice }, check: (fresh) => checkStake(askPrice, currency, fresh), print };
    });
  }

  group
    .command("sell")
    .summary("Sell a contract before it expires.")
    .description(`Sell a contract before it expires.\n\n${SAFETY_HELP}`)
    .argument("<contract_id>", "Contract ID, such as 250331908408.", parseContractId)
    .option(
      "--price <min>",
      "Lowest price to sell for. Multipliers and Accumulators sell at the market price. Default: the market price.",
      parseDecimal,
    )
    .option("--yes", "Don't ask before a real-account trade. allow_real_with_yes set to false, or to a list without this account, turns this off.")
    .action(async (contractId: RawNumber, options: { price?: RawNumber; yes?: boolean }, command: Command) => {
      const chosen = await begin(command);
      const { account } = chosen;
      await moveMoney(chosen, options.yes, async (session, gate) => {
        const payload: Payload = { sell: contractId, price: options.price ?? 0 };
        const print = (reply: Reply) => tradeContractReply(reply, "sell", contractId);
        if (!gate.ask) return { card: [], payload, print };
        const contract = await openContract(session, contractId, account);
        const named = await contractCard(contract, contractId, account);
        const marketPrice = named.contractType !== undefined && sellsAtMarketPrice(named.contractType);
        const minPrice = options.price !== undefined && compareDecimals(options.price.rawJSON, "0") !== 0 ? options.price : undefined;
        if (minPrice !== undefined && !marketPrice) {
          return { card: sellCard({ ...named, minPrice: minPrice.rawJSON }), payload, print };
        }
        const priceIgnored = minPrice !== undefined;
        return {
          confirm: () =>
            confirmStreaming(session, {
              subscribe: { proposal_open_contract: 1, contract_id: contractId },
              read: (reply) => streamedContract(reply, contractId),
              card: (update) => {
                const bidPrice = plainAmount(update.bid_price);
                // Same update only: a missing buy_price drops the line.
                const buyPrice = plainAmount(update.buy_price);
                const profit = bidPrice === undefined || buyPrice === undefined ? undefined : signedProfit(subtractDecimals(bidPrice, buyPrice));
                const unsellable: Unsellable | undefined = !sellable(update)
                  ? isRaw(update.is_valid_to_cancel, "1")
                    ? "deal-cancellation"
                    : "other"
                  : undefined;
                return sellCard({
                  ...named,
                  ...(bidPrice !== undefined && { bidPrice }),
                  ...(profit !== undefined && { profit }),
                  ...(priceIgnored && { priceIgnored }),
                  ...(unsellable !== undefined && { unsellable }),
                });
              },
              answerable: sellable,
              payload: () => payload,
            }),
          print,
        };
      });
    });

  group
    .command("cancel")
    .summary("Cancel a Multipliers contract during its deal cancellation period.")
    .description(`Cancel a Multipliers contract during its deal cancellation period.\n\n${SAFETY_HELP}`)
    .argument("<contract_id>", "Contract ID, such as 250331908408.", parseContractId)
    .option("--yes", "Don't ask before a real-account trade. allow_real_with_yes set to false, or to a list without this account, turns this off.")
    .action(async (contractId: RawNumber, options: { yes?: boolean }, command: Command) => {
      const chosen = await begin(command);
      const { account } = chosen;
      await moveMoney(chosen, options.yes, async (session, gate) => {
        const payload: Payload = { cancel: contractId };
        const print = (reply: Reply) => tradeContractReply(reply, "cancel", contractId);
        if (!gate.ask) return { card: [], payload, print };
        const contract = await openContract(session, contractId, account);
        if (isRaw(contract.is_valid_to_cancel, "0"))
          throw isRow(contract.cancellation) ? cancellationEnded(contractId) : noDealCancellation(contractId);
        const buyPrice = plainAmount(contract.buy_price);
        const fee = isRow(contract.cancellation) ? plainAmount(contract.cancellation.ask_price) : undefined;
        const named = await contractCard(contract, contractId, account);
        if (!isRow(contract.cancellation)) {
          return {
            card: cancelCard({ ...named, ...(buyPrice !== undefined && { buyPrice }) }),
            payload,
            print,
          };
        }
        return {
          confirm: () =>
            confirmStreaming(session, {
              subscribe: { proposal_open_contract: 1, contract_id: contractId },
              read: (reply) => {
                const update = streamedContract(reply, contractId);
                if (isRaw(update.is_valid_to_cancel, "0")) throw cancellationEnded(contractId);
                return update;
              },
              card: (update) => {
                const timeLeft = cancelTimeLeft(update);
                return cancelCard({
                  ...named,
                  ...(buyPrice !== undefined && { buyPrice }),
                  ...(fee !== undefined && { fee }),
                  ...(timeLeft !== undefined && { timeLeft }),
                });
              },
              payload: () => payload,
            }),
          print,
        };
      });
    });

  const given = new Set<string>();
  const update = group
    .command("update")
    .summary("Set or remove a contract's take profit and stop loss, or list past changes.")
    .description(`Set or remove a contract's take profit and stop loss, or list past changes.\n\n${SAFETY_HELP}`)
    .argument("<contract_id>", "Contract ID, such as 250331908408.", parseContractId)
    .option("--take-profit <amount>", "New take profit amount.", parseDecimal)
    .option("--no-take-profit", "Remove the take profit.")
    .option("--stop-loss <amount>", "New stop loss amount.", parseDecimal)
    .option("--no-stop-loss", "Remove the stop loss.")
    .option("--history", "List past changes to take profit and stop loss instead.")
    .option("--yes", "Don't ask before a real-account trade. allow_real_with_yes set to false, or to a list without this account, turns this off.");
  for (const name of LIMIT_OPTIONS) update.on(`option:${name}`, () => given.add(name));
  update.action(async (contractId: RawNumber, options: UpdateOptions, command: Command) => {
    checkUpdateOptions(options, given);
    if (options.history) {
      const { credential, account } = await begin(command);
      await withSession(context, credential, account, io.stderr, async (session) => {
        const reply = await session.request({ contract_update_history: 1, contract_id: contractId });
        if (reply.msg_type !== "contract_update_history") throw unreadableReply();
        writeData(
          toRows(reply.contract_update_history).map((row) => withAccount(account, row)),
          format,
          io.stdout,
          io.stderr,
        );
      });
      return;
    }
    const limitOrder: Payload = {
      ...(options.takeProfit !== undefined && { take_profit: options.takeProfit || null }),
      ...(options.stopLoss !== undefined && { stop_loss: options.stopLoss || null }),
    };
    const chosen = await begin(command);
    const { account } = chosen;
    await moveMoney(chosen, options.yes, async (session, gate) => {
      let card: string[] = [];
      if (gate.ask) {
        const contract = await openContract(session, contractId, account);
        const limit = (value: RawNumber | false | undefined) => (value === undefined ? undefined : value === false ? false : value.rawJSON);
        const takeProfit = limit(options.takeProfit);
        const stopLoss = limit(options.stopLoss);
        card = updateCard({
          ...(await contractCard(contract, contractId, account)),
          ...(takeProfit !== undefined && { takeProfit }),
          ...(stopLoss !== undefined && { stopLoss }),
        });
      }
      return {
        card,
        payload: { contract_update: 1, contract_id: contractId, limit_order: limitOrder },
        print: (reply) => ({ contract_id: contractId, ...replyRecord(reply, "contract_update") }),
      };
    });
  });

  group
    .command("watch")
    .description("Show a contract's updates until it closes, or until you press Ctrl+C.")
    .argument("<contract_id>", "Contract ID, such as 250331908408.", parseContractId)
    .action(async (contractId: RawNumber, _options: object, command: Command) => {
      const { credential, account } = await begin(command);
      const write = streamWriter(io, format);
      try {
        await withSession(context, credential, account, io.stderr, async (session) => {
          const stream = new AbortController();
          let failure: { error: unknown } | undefined;
          await session.subscribe(
            { proposal_open_contract: 1, contract_id: contractId },
            (reply) => {
              try {
                const contract = replyRecord(reply, "proposal_open_contract");
                if (contract.contract_id === undefined) throw new CliError(ExitCode.Unexpected, `${noContract(contractId, account)}.`);
                if (!isRaw(contract.contract_id, contractId.rawJSON)) throw unreadableReply();
                const row = withAccount(account, contract);
                write(format === "table" ? watchTable(row) : row);
                return isRaw(contract.is_sold, "1") || (typeof contract.status === "string" && contract.status !== "open");
              } catch (error) {
                failure = { error };
                stream.abort();
                return false;
              }
            },
            { reportExpiry: true, signal: stream.signal },
          );
          if (failure !== undefined) throw failure.error;
        });
      } finally {
        write.end();
      }
    });
}

/** A `proposal` reply's quote, or the error for one the CLI can't read. */
function readQuote(reply: Reply): Quote {
  try {
    const proposal = replyRecord(reply, "proposal");
    const { id, ask_price: askPrice } = proposal;
    if (typeof id !== "string" || !isRawNumber(askPrice)) throw unreadableReply();
    return { proposal, id, askPrice };
  } catch (error) {
    throw nothingTraded(error);
  }
}

/** The record under `type` in a reply whose `msg_type` is `type`, or the error for any other reply. */
function replyRecord(reply: Reply, type: string): Row {
  if (reply.msg_type !== type) throw unreadableReply();
  return toRow(reply[type]);
}

/** A `sell` or `cancel` receipt's record, or the error for one of another type or contract. */
function tradeContractReply(reply: Reply, type: "sell" | "cancel", contractId: RawNumber): Row {
  const record = replyRecord(reply, type);
  if (record.contract_id !== undefined && !isRaw(record.contract_id, contractId.rawJSON)) throw unreadableReply();
  return record;
}

function watchTable(row: Row): Row {
  return Object.fromEntries(WATCH_FIELDS.filter((key) => row[key] != null).map((key) => [key, row[key] as JsonValue]));
}

function checkUpdateOptions(options: UpdateOptions, given: ReadonlySet<string>): void {
  if (options.history) {
    if (given.size > 0) throw usage("--history can't be used with --take-profit, --stop-loss, --no-take-profit or --no-stop-loss.");
    return;
  }
  for (const limit of ["take-profit", "stop-loss"]) {
    if (given.has(limit) && given.has(`no-${limit}`)) throw usage(`Give --${limit} or --no-${limit}, not both.`);
  }
  if (given.size === 0) throw usage("Give --take-profit, --stop-loss, --no-take-profit or --no-stop-loss.");
}

function parseContractId(value: string): RawNumber {
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidArgumentError("Enter the contract's ID: a positive whole number, such as 250331908408.");
  return rawNumber(value);
}

function isRaw(value: JsonValue | undefined, digits: string): boolean {
  return isRawNumber(value) && value.rawJSON === digits;
}

/** A streamed `proposal_open_contract` update, or the error for a contract that has closed or an update the CLI can't read. */
function streamedContract(reply: Reply, contractId: RawNumber): Row {
  if (reply.msg_type !== "proposal_open_contract" || !isRow(reply.proposal_open_contract)) throw nothingTraded(unreadableReply());
  const update = reply.proposal_open_contract;
  if (!isRaw(update.contract_id, contractId.rawJSON)) throw nothingTraded(unreadableReply());
  if (isRaw(update.is_sold, "1") || isRaw(update.is_expired, "1")) throw closed(contractId);
  return update;
}

/** Whether a contract update can be sold; an `is_valid_to_sell` other than the raw `0` counts as yes. */
function sellable(update: Row): boolean {
  return !isRaw(update.is_valid_to_sell, "0");
}

function cancellationEnded(contractId: RawNumber): CliError {
  return new CliError(ExitCode.Unexpected, `The deal cancellation period for contract ${contractId.rawJSON} has ended, so nothing was sent.`);
}

function noDealCancellation(contractId: RawNumber): CliError {
  return new CliError(
    ExitCode.Unexpected,
    `Contract ${contractId.rawJSON} doesn't include deal cancellation, so it can't be cancelled. Nothing was sent.`,
  );
}

function closed(contractId: RawNumber): CliError {
  return new CliError(ExitCode.Unexpected, `Contract ${contractId.rawJSON} has already closed, so nothing was sent.`);
}

function noContract(contractId: RawNumber, account: Account): string {
  return `The Deriv API has no contract ${contractId.rawJSON} on account ${account.id}`;
}

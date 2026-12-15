import type { Command } from "commander";
import type { TradeSettings } from "./account-config.js";
import { secretReply, sendInterruptible, sendOnce, withoutNothingTraded, withSession, type AccountSession } from "./account-session.js";
import { signedInAccount, withAccount, type Account, type GlobalOptions } from "./accounts.js";
import { fieldMessage, loadSchemas, schemaErrors } from "./api-schemas.js";
import type { CommandDeps } from "./command-deps.js";
import {
  addBuyOptions,
  addContractOptions,
  checkContractOptions,
  contractTemplate,
  isMultipliers,
  withContractsHint,
  type TemplateOptions,
} from "./contract-options.js";
import { CliError, usage } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { isPlainObject } from "./objects.js";
import { bufferWriter, streamWriter, writeData, type Row, type StreamWriter } from "./output.js";
import { ConnectionExpiredError, holdsSessionUrl, isRow, request, toRow, toRows, unreadableReply, type Payload, type Reply } from "./public-api.js";
import { rawNumber, type JsonValue } from "./raw-json.js";
import {
  CURRENCY,
  plainAmount,
  plainOrAbsent,
  plainText,
  resumeCard,
  resumeCardTerms,
  startCard,
  type ResumeCardTerms,
  startCardTerms,
  SYMBOL,
  symbolName,
} from "./real-money-card.js";
import { afterDone, checkWriter } from "./secrets.js";
import {
  buildStrategyParams,
  checkParamSources,
  checkStrategyParams,
  parametersHint,
  parseParamOption,
  parseParamsJson,
  plainParams,
  type ParamEntry,
} from "./strategy-params.js";
import {
  checkRunStakes,
  CONFIG_LIST,
  confirmCard,
  preflight,
  refusalReason,
  RUN_SAFETY_HELP,
  RUN_STOP_LOSS_HELP,
  type Gate,
} from "./trade-safety.js";
import { readSettingsForgettingYes, warnYesOnce } from "./yes-warning.js";

interface StartOptions extends TemplateOptions {
  param?: ParamEntry[];
  params?: Payload;
  follow?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

/** The fields a run shows in a table, in order. */
const RUN_FIELDS = [
  "account_id",
  "account_type",
  "run_id",
  "status",
  "strategy_id",
  "start_time",
  "stop_time",
  "stop_reason",
  "total_stake",
  "total_payout",
];
const STRATEGY_FIELDS = ["strategy_id", "display_name", "description", "supported_contract_types"];
const STRATEGY_ID = /^\w{1,64}$/;
const RUN_ID = /^[\w-]{1,128}$/;
const NO_STRATEGY = "The Deriv API has no strategy with that ID.";
const NO_CONTRACT_TYPES = "The Deriv API lists no contract types for this strategy, so it can't be started.";
const STRATEGIES_HINT = "Run `deriv auto strategies` to see them.";
const START_UNKNOWN = "The run may have started: run `deriv auto list` to check, and `deriv auto stop <run_id>` to stop it.";
const START_UNREADABLE = "The run started, but the CLI can't read the Deriv API's reply. Run `deriv auto list` to see it.";
const resumeUnreadable = (id: string) => `The run resumed, but the CLI can't read the Deriv API's reply. Run \`deriv auto get ${id}\` to see it.`;
const START_SECRET =
  "The run started, but the Deriv API's reply holds a secret, so the CLI won't print it. Run `deriv auto list` to see it, and `deriv auto stop <run_id>` to stop it.\n";
const NOTHING_STARTED = "Nothing was started.";
const NOTHING_RESUMED = "Nothing was resumed.";

export function addAutoCommand(program: Command, { io, format, context }: CommandDeps): void {
  const { auth } = context;
  const summary = "List the automated trading strategies, and start, follow, pause, resume and stop runs. Default: your demo account.";
  const group = program.command("auto").summary(summary).description(`${summary}\n\n${RUN_STOP_LOSS_HELP}`);

  const begin = (command: Command) => signedInAccount(auth, io.stderr, context.timeoutMs, command.optsWithGlobals<GlobalOptions>().account);
  const noSecret = (session: AccountSession, text: string) => {
    if (session.reveals(text)) throw secretReply();
  };
  const shown = (session: AccountSession, row: Row) => {
    noSecret(session, JSON.stringify(row));
    return format === "table" ? runTable(row) : row;
  };
  const keepsBuying = (runId: string) => `It keeps buying until it stops or you run \`deriv auto stop ${runId}\`.`;
  const startedAndGoing = (runId: string) =>
    `The run started and keeps going on Deriv's server: run \`deriv auto get ${runId}\` to see it, or \`deriv auto stop ${runId}\` to stop it.`;

  async function strategyList(): Promise<Row[]> {
    return toRows(toRow((await request(context, { auto_list_strategies: 1 })).auto_list_strategies).strategies);
  }

  /** Streams `runId`'s updates until it stops or the user presses Ctrl+C, then says the run keeps going. */
  async function follow(session: AccountSession, account: Account, runId: string, write: StreamWriter): Promise<void> {
    noSecret(session, runId);
    let stopped = false;
    await session.subscribe(
      { auto_get: 1, run_id: runId },
      (reply) => {
        if (!isRow(reply.auto_get) || reply.auto_get.run_id !== runId) return false;
        const run = reply.auto_get;
        write(shown(session, withAccount(account, run)));
        stopped = run.status === "stopped";
        return stopped;
      },
      { reportExpiry: true },
    );
    if (!stopped) {
      write.end();
      io.stderr.write(`Stopped following run ${runId}. The run keeps going on Deriv's server: run \`deriv auto stop ${runId}\` to stop it.\n`);
    }
  }

  group
    .command("strategies")
    .description("List the strategies, or show one strategy's parameters. No sign-in needed.")
    .argument("[strategy_id]", "Strategy ID, such as martingale.", parseStrategyId)
    .action(async (strategyId: string | undefined) => {
      const strategies = await strategyList();
      if (strategyId === undefined) {
        writeData(
          strategies.map((strategy) => pick(strategy, STRATEGY_FIELDS)),
          format,
          io.stdout,
          io.stderr,
        );
        return;
      }
      const strategy = strategies.find((candidate) => candidate.strategy_id === strategyId);
      if (strategy === undefined) throw usage(NO_STRATEGY, STRATEGIES_HINT);
      if (format !== "table") {
        writeData(pick(strategy, [...STRATEGY_FIELDS, "parameters"]), format, io.stdout);
        return;
      }
      writeData(parameterRows(strategy.parameters), format, io.stdout, io.stderr);
    });

  const start = group
    .command("start")
    .summary("Start a run. Use --dry-run to check it first.")
    .description(`Start a run of a strategy on a symbol. Use --dry-run to check it first.\n\n${RUN_SAFETY_HELP}`)
    .argument("<strategy_id>", "Strategy ID, such as martingale. Run `deriv auto strategies` to see them.", parseStrategyId)
    .argument("<symbol>", "Symbol, such as R_100.");
  addContractOptions(start, (same) => same, { amount: "initial-stake" });
  addBuyOptions(start, {
    takeProfit: "Take profit amount of each contract. The run's own limit is the strategy's take_profit parameter.",
    stopLoss: "Stop loss amount of each contract. The strategy's stop_loss parameter sets the run's threshold.",
  })
    .option("--param <name=value>", "Strategy parameter, such as stop_loss=50.00. Repeat it for each parameter.", parseParamOption)
    .option("--params <json>", `Strategy parameters as a JSON object, such as '{"take_profit":"20","stop_loss":"50.00"}'.`, parseParamsJson)
    .option("--follow", "Show the run's updates after it starts, until it stops or you press Ctrl+C.")
    .option("--dry-run", "Check everything and show the request, but don't start the run.")
    .option("--yes", "Don't ask before a real-account run. allow_real_with_yes set to false, or to a list without this account, turns this off.")
    .action(async (strategyId: string, symbol: string, options: StartOptions, command: Command) => {
      checkContractOptions(options);
      if (options.multiplier !== undefined && !isMultipliers(options.type)) {
        throw usage("--multiplier works with Multipliers only. For a strategy's multiplier, use --param multiplier=<value>.");
      }
      if (options.dryRun && options.follow) throw usage("--follow doesn't work with --dry-run, because nothing is started.");
      const sources = {
        ...(options.params !== undefined && { params: options.params }),
        ...(options.param !== undefined && { paramList: options.param }),
        ...(options.amount !== undefined && { amount: options.amount }),
      };
      checkParamSources(sources);

      const strategy = (await strategyList()).find((candidate) => candidate.strategy_id === strategyId);
      if (strategy === undefined) throw usage(NO_STRATEGY, STRATEGIES_HINT);
      const supported = Array.isArray(strategy.supported_contract_types)
        ? strategy.supported_contract_types.filter((type): type is string => typeof type === "string")
        : [];
      if (supported.length === 0) throw usage(NO_CONTRACT_TYPES);
      if (!supported.includes(options.type)) {
        throw usage(`This strategy doesn't support that contract type. It supports: ${supported.join(", ")}.`, STRATEGIES_HINT);
      }
      const { send, plain } = buildStrategyParams(strategy.parameters, sources, strategyId);
      checkStrategyParams(strategy.parameters, plain, strategyId);
      if (send.initial_stake !== undefined && plainAmount(send.initial_stake) === undefined) {
        throw usage("Give initial_stake as an amount such as 10 or 10.50, with no sign, exponent or leading zeros.", parametersHint(strategyId));
      }

      const { credential, account } = await begin(command);
      const { currency } = account.record;
      if (typeof currency !== "string") throw unreadableReply();

      let gate: Gate = { ask: false };
      let settings: TradeSettings | undefined;
      let refusal: string | undefined;
      const settingsFor = () => readSettingsForgettingYes(auth);
      const gateFor = () => preflight({ account, yes: options.yes === true, settingsFor, terminal: auth.terminal, subject: "start" });
      if (!options.dryRun) {
        gate = gateFor();
        if (gate.ask && !CURRENCY.test(currency)) throw unreadableReply();
        settings = gate.settings;
      } else if (account.type !== "demo") {
        try {
          gateFor();
        } catch (error) {
          refusal = refusalReason(error);
        }
        const read = settingsFor();
        if (!("unreadablePath" in read)) settings = read;
      }

      let params = send;
      if (settings !== undefined) {
        try {
          params = checkRunStakes({ schema: strategy.parameters, params, settings, currency, subject: "start" });
        } catch (error) {
          if (!options.dryRun) throw error;
          refusal ??= refusalReason(error);
        }
      }
      checkStrategyParams(strategy.parameters, plainParams(params), strategyId);

      const stake = plainAmount(params.initial_stake);
      const template = contractTemplate(symbol, options, currency, stake === undefined ? undefined : rawNumber(stake));
      const fields: Payload = { strategy_id: strategyId, contract_template: template, strategy_parameters: params };
      const payload: Payload = { auto_start: 1, ...fields };
      checkRequest(payload);

      // A one-time session URL in a parameter is a secret even when this command hasn't registered it yet.
      if (holdsSessionUrl(JSON.stringify(params)))
        throw usage("A strategy parameter holds a one-time session URL, so the CLI won't show or send it.");

      if (options.dryRun) {
        writeData(withAccount(account, fields), format, io.stdout);
        if (refusal !== undefined) io.stderr.write(`Note: without --dry-run, this run would be refused: ${refusal}. ${CONFIG_LIST}\n`);
        return;
      }
      if (gate.ask) {
        const card = startCard({
          accountId: account.id,
          strategyId,
          symbolName: await symbolName(context, symbol),
          contractType: options.type,
          ...(options.duration !== undefined && { duration: options.duration }),
          ...startCardTerms(options),
          params,
          typed: Object.keys(send),
          currency,
        });
        await confirmCard(auth.prompts, io.stderr, card, `Cancelled. ${NOTHING_STARTED}`);
        // Stops before the OTP request only if settings changed while the card was open; the check that counts is the second gateFor() in withSession, whose settings go to warnYesOnce.
        gateFor();
      }

      await withSession(context, credential, account, io.stderr, async (session) => {
        const latest = gateFor();
        if (latest.settings) warnYesOnce(auth, latest.settings, account.id, options.yes === true, io.stderr);
        const reply = await sendInterruptible(context, session, payload, { unknown: START_UNKNOWN, nothing: NOTHING_STARTED }).catch(
          (error: unknown) => {
            throw withContractsHint(error);
          },
        );
        const run = runOf(reply, "auto_start", START_UNREADABLE);
        if (!RUN_ID.test(run.run_id)) throw new CliError(ExitCode.Unexpected, START_UNREADABLE);
        const note = `Run ${run.run_id} started. Stop it any time: deriv auto stop ${run.run_id}\n`;
        if (!options.follow) {
          afterDone(
            () => {
              writeData(shown(session, withAccount(account, run)), format, io.stdout);
              io.stderr.write(note);
            },
            START_SECRET,
            io.stderr,
          );
          return;
        }
        const write = streamWriter(io, format);
        try {
          let printed = false;
          afterDone(
            () => {
              const record = shown(session, withAccount(account, run));
              const buffer = bufferWriter(io.stdout);
              writeData(record, format === "table" ? "table" : "ndjson", buffer.writer);
              checkWriter(io.stdout, buffer.text());
              io.stderr.write(note);
              write(record);
              printed = true;
            },
            START_SECRET,
            io.stderr,
          );
          if (!printed) return;
          await follow(session, account, run.run_id, write).catch((error: unknown) => {
            write.end();
            const id = run.run_id;
            const stoppedFollowing = `Stopped following run ${id}: ${secretReply().message} ${startedAndGoing(id)}\n`;
            if (error instanceof ConnectionExpiredError) {
              const selected = command.optsWithGlobals<GlobalOptions>().account;
              let accountOption = "";
              if (selected !== undefined) {
                accountOption = /^\w[\w-]*$/.test(selected) ? ` --account ${selected}` : ` --account='${selected.replaceAll("'", "'\\''")}'`;
              }
              const needsSeparator = id.startsWith("-");
              const getArgs = needsSeparator ? `--follow${accountOption} -- ${id}` : `${id} --follow${accountOption}`;
              const stopArgs = needsSeparator ? `${accountOption} -- ${id}`.trimStart() : `${id}${accountOption}`;
              afterDone(
                () =>
                  io.stderr.write(
                    `Stopped following run ${id}: ${ConnectionExpiredError.reason} ` +
                      `Run \`deriv auto get ${getArgs}\` to keep following, or \`deriv auto stop ${stopArgs}\` to stop it.\n`,
                  ),
                stoppedFollowing,
                io.stderr,
              );
              return;
            }
            afterDone(
              () => io.stderr.write(`Stopped following run ${id}: ${withoutNothingTraded(messageOf(error))} ${startedAndGoing(id)}\n`),
              stoppedFollowing,
              io.stderr,
            );
          });
        } finally {
          write.end();
        }
      });
    });

  group
    .command("list")
    .description("List your runs.")
    .action(async (_options: object, command: Command) => {
      const { credential, account } = await begin(command);
      await withSession(context, credential, account, io.stderr, async (session) => {
        const runs = toRows(toRow((await session.request({ auto_list: 1 })).auto_list).runs);
        writeData(
          runs.map((run) => shown(session, withAccount(account, run))),
          format,
          io.stdout,
          io.stderr,
        );
      });
    });

  group
    .command("get")
    .description("Show a run. Use --follow to show its updates until it stops.")
    .argument("<run_id>", "Run ID, such as the run_id from `deriv auto list`.", parseRunId)
    .option("--follow", "Show the run's updates until it stops or you press Ctrl+C.")
    .action(async (runId: string, options: { follow?: boolean }, command: Command) => {
      const { credential, account } = await begin(command);
      await withSession(context, credential, account, io.stderr, async (session) => {
        if (!options.follow) {
          const run = toRow((await session.request({ auto_get: 1, run_id: runId })).auto_get);
          if (run.run_id !== runId) throw new CliError(ExitCode.Unexpected, `The Deriv API sent a different run than run ${runId}.`);
          writeData(shown(session, withAccount(account, run)), format, io.stdout);
          return;
        }
        const write = streamWriter(io, format);
        try {
          await follow(session, account, runId, write);
        } finally {
          write.end();
        }
      });
    });

  for (const [name, done, description] of [
    ["pause", "paused", "Pause a run. Contracts already open keep running. No question on any account."],
    ["stop", "stopped", "Stop a run. Contracts already open keep running. No question on any account."],
  ] as const) {
    group
      .command(name)
      .description(description)
      .argument("<run_id>", "Run ID, such as the run_id from `deriv auto list`.", parseRunId)
      .action(async (runId: string, _options: object, command: Command) => {
        const { credential, account } = await begin(command);
        await withSession(context, credential, account, io.stderr, async (session) => {
          const call = `auto_${name}`;
          const followUp = `The run may have ${done}: run \`deriv auto get ${runId}\` to check.`;
          const reply = await sendOnce(
            session,
            { [call]: 1, run_id: runId },
            { unknownOutcome: followUp, notSent: `Nothing was sent: run \`deriv auto ${name} ${runId}\` again.` },
          );
          const run = runOf(reply, call, `${unreadableReply().message} ${followUp}`);
          if (run.run_id !== runId) {
            throw new CliError(
              ExitCode.Unexpected,
              `The Deriv API sent a different run than run ${runId}. Run \`deriv auto get ${runId}\` to check whether it ${done}.`,
            );
          }
          afterDone(
            () => {
              writeData(shown(session, withAccount(account, run)), format, io.stdout);
              if (run.status === done) io.stderr.write(`Run ${runId} ${done}.\n`);
            },
            `The Deriv API accepted the ${name} request, but its reply holds a secret, so the CLI won't print it. Run \`deriv auto get ${runId}\` to check whether it ${done}.\n`,
            io.stderr,
          );
        });
      });
  }

  group
    .command("resume")
    .summary("Resume a paused run.")
    .description(`Resume a paused run.\n\n${RUN_SAFETY_HELP}`)
    .argument("<run_id>", "Run ID, such as the run_id from `deriv auto list`.", parseRunId)
    .option("--yes", "Don't ask before a real-account run. allow_real_with_yes set to false, or to a list without this account, turns this off.")
    .action(async (runId: string, options: { yes?: boolean }, command: Command) => {
      const { credential, account } = await begin(command);
      const gateFor = () =>
        preflight({
          account,
          yes: options.yes === true,
          settingsFor: () => readSettingsForgettingYes(auth),
          terminal: auth.terminal,
          subject: { resume: runId },
        });
      const gate = gateFor();
      await withSession(context, credential, account, io.stderr, async (session) => {
        const run = toRow((await session.request({ auto_get: 1, run_id: runId })).auto_get);
        noSecret(session, JSON.stringify(run));
        if (typeof run.run_id !== "string" || run.run_id !== runId)
          throw new CliError(ExitCode.Unexpected, `The Deriv API sent a different run than run ${runId}, so nothing was resumed.`);
        if (run.status === "running") throw new CliError(ExitCode.Unexpected, `Run ${runId} is already running, so nothing was sent.`);
        if (run.status === "stopped") throw new CliError(ExitCode.Unexpected, `Run ${runId} has stopped and can't be resumed, so nothing was sent.`);
        if (run.status !== "paused") throw new CliError(ExitCode.Unexpected, `Run ${runId} isn't paused, so nothing was sent.`);
        const template = isPlainObject(run.contract_template) ? (run.contract_template as Row) : {};
        if (template.currency !== undefined && typeof template.currency !== "string") throw unreadableReply();
        const currency = text(template.currency) ?? text(account.record.currency);
        if (currency === undefined || !CURRENCY.test(currency)) throw unreadableReply();
        const runParams = isPlainObject(run.strategy_parameters) ? (run.strategy_parameters as Payload) : {};
        const checkStakes = (settings: TradeSettings) =>
          checkRunStakes({ schema: undefined, params: runParams, settings, currency, subject: { resume: runId } });
        let params = runParams;
        if (gate.settings) params = checkStakes(gate.settings);
        if (gate.ask) {
          const terms = checkShowable(run, template, params);
          const strategy = text(run.strategy_id);
          const symbol = text(template.underlying_symbol);
          const contractType = text(template.contract_type);
          const card = resumeCard({
            accountId: account.id,
            runId,
            ...(strategy !== undefined && { strategyId: strategy }),
            ...(symbol !== undefined && { symbolName: await symbolName(context, symbol) }),
            ...(contractType !== undefined && { contractType }),
            ...terms,
            params,
            currency,
          });
          await confirmCard(auth.prompts, io.stderr, card, `Cancelled. ${NOTHING_RESUMED}`);
        }
        const latest = gateFor();
        if (latest.settings) {
          checkStakes(latest.settings);
          warnYesOnce(auth, latest.settings, account.id, options.yes === true, io.stderr);
        }
        const reply = await sendInterruptible(
          context,
          session,
          { auto_resume: 1, run_id: runId },
          { unknown: `The run may have resumed: run \`deriv auto get ${runId}\` to check.`, nothing: NOTHING_RESUMED },
        );
        const resumed = runOf(reply, "auto_resume", resumeUnreadable(runId));
        if (resumed.run_id !== runId) throw new CliError(ExitCode.Unexpected, resumeUnreadable(runId));
        afterDone(
          () => {
            writeData(shown(session, withAccount(account, resumed)), format, io.stdout);
            io.stderr.write(`Run ${runId} resumed. ${keepsBuying(runId)}\n`);
          },
          `The run resumed, but the Deriv API's reply holds a secret, so the CLI won't print it. Run \`deriv auto get ${runId}\` to see it. ${keepsBuying(runId)}\n`,
          io.stderr,
        );
      });
    });

  /** Checks the `auto_start` request against the pinned schema, as `deriv api` checks a payload. */
  function checkRequest(payload: Payload): void {
    const schemas = loadSchemas(context.schemasDir);
    const [error] = schemaErrors(schemas.json("auto_start_request.schema.json"), JSON.parse(JSON.stringify(payload)));
    if (error !== undefined) throw usage(fieldMessage(error, "auto_start", schemas.knownNames(), "The request"));
  }
}

function parseStrategyId(value: string): string {
  if (!STRATEGY_ID.test(value)) throw usage("Enter the strategy's ID, such as martingale.", STRATEGIES_HINT);
  return value;
}

function parseRunId(value: string): string {
  if (!RUN_ID.test(value)) throw usage("Enter the run's ID, such as the run_id from `deriv auto list`.");
  return value;
}

/** The CLI's own message for a thrown value, which every error of a session carries already masked. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The run record in `reply[field]`, or exits 1 with `unreadable` when it has none or no `run_id`. */
function runOf(reply: Reply, field: string, unreadable: string): Row & { run_id: string } {
  const run = reply[field];
  if (!isPlainObject(run) || typeof run.run_id !== "string") throw new CliError(ExitCode.Unexpected, unreadable);
  return run as Row & { run_id: string };
}

function pick(row: Row, fields: readonly string[]): Row {
  return Object.fromEntries(fields.filter((key) => row[key] !== undefined).map((key) => [key, row[key] as JsonValue]));
}

function runTable(row: Row): Row {
  return Object.fromEntries(RUN_FIELDS.filter((key) => row[key] != null).map((key) => [key, row[key] as JsonValue]));
}

/** One row per parameter of a strategy's schema, in the schema's order. */
function parameterRows(parameters: JsonValue | undefined): Row[] {
  if (!isPlainObject(parameters)) return [];
  const schema = parameters as Row;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const properties = isPlainObject(schema.properties) ? (schema.properties as Row) : {};
  return Object.entries(properties).map(([name, property]) => {
    const fields = isPlainObject(property) ? (property as Row) : {};
    return {
      name,
      type: Array.isArray(fields.type) ? fields.type.filter((type) => typeof type === "string").join(" or ") : (text(fields.type) ?? ""),
      required: required.includes(name),
      description: text(fields.description) ?? "",
    };
  });
}

function text(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Fails unless each run detail the resume card shows, when present, is a plain ID, symbol, barrier, duration, duration unit or amount, so the question reads only as the CLI wrote it; returns the template's terms. The currency is checked before the stake checks. */
function checkShowable(run: Row, template: Row, params: Payload): ResumeCardTerms {
  const terms = resumeCardTerms(template);
  const checks = [
    plainOrAbsent(run.strategy_id, (value) => plainText(value, STRATEGY_ID)),
    plainOrAbsent(template.underlying_symbol, (value) => plainText(value, SYMBOL)),
    plainOrAbsent(template.contract_type, (value) => plainText(value, SYMBOL)),
    plainOrAbsent(params.initial_stake, plainAmount),
    plainOrAbsent(params.max_stake, plainAmount),
    plainOrAbsent(params.stop_loss, plainAmount),
    plainOrAbsent(params.take_profit, plainAmount),
  ];
  if (terms === undefined || !checks.every((check) => check.ok)) throw unreadableReply();
  return terms;
}

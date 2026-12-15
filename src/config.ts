import { statSync } from "node:fs";
import { Argument, type Command } from "commander";
import {
  CONFIG_KEYS,
  configPath,
  describeConfig,
  stakeValue,
  UnreadableConfigError,
  type ConfigDescription,
  type ConfigKey,
} from "./account-config.js";
import { listAccounts } from "./accounts.js";
import type { CommandDeps } from "./command-deps.js";
import type { AuthContext } from "./context.js";
import { readCredential } from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { bufferWriter, writeData, type Row, type Writer } from "./output.js";
import { isRawNumber } from "./raw-json.js";
import { README_URL, onFor } from "./trade-safety.js";

export function addConfigCommand(program: Command, { io, format, explicit, context }: CommandDeps): void {
  const { auth, timeoutMs } = context;
  const group = program.command("config").description("Show your CLI settings and where each one comes from. Nothing here changes them.");

  group
    .command("list")
    .description("List your settings, the file they're in, and the settings in effect for each real account.")
    .action(async () => {
      let config = readable(auth);
      const credential = await readCredential(auth, io.stderr);
      let accounts: Row[] | null = null;
      if (credential === undefined) {
        io.stderr.write("Sign in with `deriv auth login` to see the settings for each real account.\n");
      } else {
        const { trade } = config;
        const allReal = (await listAccounts(auth, credential, timeoutMs, io.stderr)).filter((account) => account.type === "real");
        const real = allReal.filter((account) => account.active);
        config = withUnknownIds(config, new Set(allReal.map((account) => account.id)));
        accounts = real.map((account) => ({
          account_id: account.id,
          currency: account.record.currency ?? null,
          real_trading: onFor(trade.realTrading, account.id),
          allow_real_with_yes: onFor(trade.allowRealWithYes, account.id),
          max_stake: stakeValue(trade.maxStake),
        }));
      }
      if (format !== "table") {
        writeData({ path: config.path, file_exists: config.exists, settings: config.settings, accounts }, format, io.stdout);
        return;
      }
      const { writer: buffer, text: table } = bufferWriter(io.stdout);
      writeData(config.settings, "table", buffer);
      if (accounts !== null && accounts.length > 0) {
        buffer.write("\n");
        writeAccountsTable(accounts, config, buffer);
      }
      buffer.write(`\nSettings file: ${config.path}${config.exists ? "" : " (not created yet)"}\n`);
      io.stdout.write(table());
      io.stderr.write(
        `${
          config.exists
            ? 'To change a setting, edit this file and set the key, for example "max_stake": 1000.00.'
            : 'To change a setting, create this file with the key, for example {"max_stake": 1000.00}.'
        }\nSee ${README_URL}.\n`,
      );
    });

  group
    .command("get")
    .description("Show one setting, its value in effect and where it comes from, or the config file's path.")
    .addArgument(new Argument("<key>", "Setting to show, or path for the config file's path.").choices([...CONFIG_KEYS, "path"]))
    .action((key: ConfigKey | "path") => {
      if (key === "path") {
        const path = configPath(auth);
        if (!explicit || format === "table") io.stdout.write(`${path}\n`);
        else writeData({ path, file_exists: statSync(path, { throwIfNoEntry: false })?.isFile() === true }, format, io.stdout);
        return;
      }
      const config = readable(auth);
      const found = config.settings.find((setting) => setting.key === key);
      if (found === undefined) throw new CliError(ExitCode.Unexpected, `The CLI can't find the setting ${key}.`);
      const { value, source, problem } = found;
      writeData({ key, value, source, problem, path: config.path }, format, io.stdout);
    });
}

/** The config file's description, or exit 1 when it can't be read or isn't the saved shape. */
function readable(auth: AuthContext): ConfigDescription {
  const config = describeConfig(auth);
  if ("unreadablePath" in config) throw new UnreadableConfigError(config.unreadablePath, config.problem);
  return config;
}

/** Adds to the `problem` of `real_trading` and `allow_real_with_yes` each listed ID that isn't in `realIds`. */
function withUnknownIds(config: ConfigDescription, realIds: Set<string>): ConfigDescription {
  const lists = { real_trading: config.trade.realTrading, allow_real_with_yes: config.trade.allowRealWithYes };
  const settings = config.settings.map((setting) => {
    if (setting.key !== "real_trading" && setting.key !== "allow_real_with_yes") return setting;
    const list = lists[setting.key];
    const unknown = Array.isArray(list) ? list.filter((id) => !realIds.has(id)) : [];
    if (unknown.length === 0) return setting;
    const sentences = unknown.map((id) => `${JSON.stringify(id)} isn't one of your real accounts. Run \`deriv accounts list\` to see them.`);
    return { ...setting, problem: [setting.problem, ...sentences].filter((text) => text !== null).join(" ") };
  });
  return { ...config, settings };
}

/** The accounts table, with each `max_stake` as the amount and currency, `none` for no limit, or `invalid`. */
function writeAccountsTable(accounts: Row[], config: ConfigDescription, out: Writer): void {
  const fromFile = config.settings.find((setting) => setting.key === "max_stake")?.source === "file";
  const rows = accounts.map((account) => {
    const { max_stake: limit, currency } = account;
    let cell = "invalid";
    if (limit === false) cell = "none";
    else if (isRawNumber(limit)) {
      cell = [limit.rawJSON, typeof currency === "string" ? currency : "", fromFile ? "" : "(default)"].filter(Boolean).join(" ");
    }
    return { ...account, max_stake: cell };
  });
  writeData(rows, "table", out);
}

# deriv-trading-cli

The Deriv Trading CLI is a command-line tool that lets developers and Deriv
clients read market data, manage their Options accounts and trade from a
terminal or a script. It is a separate product from `deriv-api-mcp` and
`deriv-trading-mcp`, with its own sign-in.

The npm package is `@deriv-com/trading-cli`, and its command is `deriv`.

## Usage

Install the CLI globally from npm and run `deriv`:

```bash
npm install -g @deriv-com/trading-cli
deriv --help
deriv --version   # or: deriv -v
```

To remove the `deriv` command, run `npm uninstall -g @deriv-com/trading-cli`.

To work on the CLI, install the dependencies in your clone, which also builds
it. Then install the CLI globally from the clone and run `deriv`:

```bash
npm ci
npm install -g .
deriv --help
```

After you change a file in `src/`, run `npm run build` before you run
`deriv` again.

The help of `deriv` and of each command group lists the commands, ending with
`help [command]`. A command's arguments and options show only with that
command's own `--help`, for example `deriv trade buy --help`. JSON help
(`--output json`, or when piped) of `deriv` and of each command group holds
the `--help` pointer as `more_help`, and the JSON help of `deriv` holds the
"Built-in safety" paragraph as `safety`. `help` works the same way at every
level and exits `0`: `deriv help` and `deriv help <command>`, such as
`deriv help trade buy`, print the same help as `deriv --help` and
`deriv <command> --help`, and `deriv <group> help` and
`deriv <group> help <command>`, such as `deriv market help ticks`, print the
same help as `deriv <group> --help` and `deriv <group> <command> --help`.

## Commands

These commands read Deriv's public Options WebSocket. They need no sign-in.

| Command | What it shows | Options (default) |
| --- | --- | --- |
| `deriv market symbols` | The active symbols | |
| `deriv market ticks <symbol>` | The latest tick for a symbol | `--follow` shows new ticks as they arrive |
| `deriv market history <symbol>` | Recent ticks or candles | `--count <n>` (`100`), `--style ticks\|candles` (`ticks`), `--granularity <seconds>` with `--style candles`: `60`, `120`, `180`, `300`, `600`, `900`, `1800`, `3600`, `7200`, `14400`, `28800`, or `86400` |
| `deriv market times` | Trading times for every symbol | `--date today\|yyyy-mm-dd` (`today`, in UTC) |
| `deriv market contracts <symbol>` | The contracts available for a symbol | |
| `deriv auto strategies [<strategy_id>]` | The automated trading strategies, or one strategy's parameters | |
| `deriv quote <symbol>` | The price of a contract | `--type <type>` and `--amount <amount>` (both required), `--duration <n><unit>` with the unit `t` (ticks), `s`, `m`, `h`, or `d`, `--basis stake` (the only value), `--currency <currency>` (`USD`), `--barrier`, `--barrier2`, `--multiplier`, and `--growth-rate <rate>` (Accumulators) |

For example:

```bash
deriv market history R_100 --style candles --granularity 60 --count 10
deriv quote R_100 --type CALL --duration 5t --amount 10
deriv market ticks R_100 --follow --output ndjson
```

`deriv quote` sends any contract type you give. If the contract type needs a
field you left out, the command shows the API's error. When the API rejects a
contract option with `ContractBuyValidationError`, the error points to
`deriv market contracts <symbol>`, which lists the contract types and options
for a symbol.

Under `--follow`, `json` and `ndjson` both print one compact JSON object per
line, per tick. `table` redraws the tick in place in a terminal, and adds each
tick below the last one when piped. A row wider than the terminal wraps onto
the next line and is still redrawn in place, with every value in full. A table
as tall as the window or taller shows the rows that fit, plus the line
`... <n> more rows. Make the window taller, or use --output json.`; when the
stream ends, the last update is written in full. With borders, the redraw and
the cut count the border lines, and a cut table keeps whole rows and drops the
bottom border.

Each command, except a `--follow` stream, waits 15 seconds for a reply. If no
reply arrives, it exits `1`. Press Ctrl+C to stop a tick stream. The Deriv API
closes connections after 1 hour. When that happens, the stream exits `1` and
keeps the ticks it already printed. Run `deriv market ticks <symbol> --follow`
again to keep following.

Prices are printed exactly as the API sent them, so `1234.50` is never printed
as `1234.5`. `--amount`, `--multiplier` and `--growth-rate` are sent with the
digits you typed.

For a call that has no command of its own, `deriv api ws` and `deriv api rest`
send one call from the confirmed endpoint list, and `deriv schema` shows the
calls and their schemas. See [Generic API calls](#generic-api-calls).

## Sign-in

The account commands, and the trading commands that come next, need you to
sign in. You sign in through your browser:

```bash
deriv auth login
```

`deriv auth login` asks no questions. It opens Deriv's sign-in page and waits
up to 5 minutes for you to approve. Before it opens the browser, it writes
this line to stderr:

```text
Waiting for you to sign in in the browser… Press Ctrl+C to cancel.
```

Staging builds only write a second line, for whoever sets up a test app:

```text
If the browser shows an error instead of the Deriv sign-in page, check that the app allows the redirect http://127.0.0.1/deriv-trading-cli/callback and the requested scopes.
```

Sign-in asks for three scopes: `trade`, for trading, `account_manage`, for
creating demo and real accounts, and `offline_access`, so the CLI can refresh
your access token. If the browser can't open, the CLI then
prints the URL to stderr so you can open it yourself. The browser tab says
you're signed in only once the token is stored; if storing it fails, or the
account list returns `401` or `403`, the CLI asks Deriv's sign-in server to
revoke the token, the tab says the sign-in failed and the terminal shows why.
When you sign in again, the CLI asks Deriv's sign-in server to revoke your
earlier sign-in's tokens once the new ones are stored.
The browser sends its reply to
`http://127.0.0.1:<port>/deriv-trading-cli/callback`. The CLI listens for it
on `127.0.0.1`, on a free port the operating system picks, so no other
program's port can stop sign-in. It answers only the reply that
belongs to this sign-in, and stops listening as soon as that reply arrives.
Over SSH, the browser on your own computer has to reach the CLI's callback
port. Read the port from `redirect_uri` in the printed sign-in link, forward it
with `ssh -L <port>:127.0.0.1:<port>`, then open the link.

Your access token lasts 1 hour. The CLI refreshes it for you at
`/oauth2/token` with a refresh token that lasts 30 days without use, so you
don't sign in again every hour. It refreshes the token before a command
sends a request when the token is about to expire, once more if the gateway
replies `401`, and in the background during long commands such as `--follow`.
Commands that run at the same time share one refresh. They take turns through
a `credentials.lock` file next to your credentials, because each refresh token
works only once. If the refresh token is expired or refused, the command exits
`3` and says to run `deriv auth login`. If the refresh fails for another
reason, such as a network error, the command exits `1` and keeps your stored
sign-in. If the CLI can't store the new tokens, it asks Deriv's sign-in server
to revoke them, and the command fails. Run `deriv auth login` to sign in again. Your old stored
sign-in stays, so the next refresh is refused and exits `3`.

If you pass an argument by mistake, such as a token, the CLI says
`Too many arguments.` without repeating it, and exits `2`.

Every sign-in ends with a summary of what the CLI can do on your accounts.
The CLI reads your account list with the new token. In a terminal, it looks
like this:

```text
$ deriv auth login
Signed in to Deriv
This CLI can trade on your accounts, including real money.
  Default account:     DOT90000001 (demo)
  Real-money trading:  off   (turn on in /home/you/.config/deriv/config.json)
  Trades with --yes:   on for all real accounts
  Real stake limit:    500.00 USD per trade
You could lose all the money in your trading accounts. Only keep what you
can afford to lose. This is not investment advice.
Risk disclosure: https://deriv.com/terms-and-conditions/risk-disclosure
```

A staging build starts with `Signed in to Deriv (staging)`. Sign-in first
resets your settings to the defaults (see "Real-money trading"), so the
summary shows the defaults. The lines read the same sources as
`deriv config list`:

- `Default account` is the account a command that names no account uses. With
  no Options accounts, the line is
  ``Options accounts:    none yet. Create a demo one with `deriv accounts create --type demo`.``
  instead. When no account can be chosen, it says to run
  `deriv accounts use <id>`.
- `Real-money trading` and `Trades with --yes` read `off`, `on for <id> only`
  (or a list of IDs), or `on for all real accounts`.
- `Real stake limit` shows the limit in effect, with the currency all your
  accounts share, `in each account's currency` when they don't share one,
  `no limit` with `"max_stake": false`, or what to fix when `"max_stake"`
  isn't valid.
- When the config file can't be read, each of these lines says
  `unknown: fix the config file <path>`. When the account list can't be read
  after sign-in, other than a `401` or `403` (see below), `Default account`
  says to run `deriv accounts list`. Either way, you're still signed in and
  the command exits `0`.

When the account list returns `401` or `403`, `deriv auth login` revokes and
discards the new token, shows the failure page in the browser tab, and exits
`3` or `4`. It doesn't store the new token, and a token from an earlier
sign-in is left as it is. Your settings were already reset when login
started. It prints nothing to stdout, and stderr holds the error. If revoking
the token fails, it first prints a warning.

`deriv auth status` shows where the token is stored, its scopes and when your
sign-in expires. In a terminal:

```text
$ deriv auth status
Deriv sign-in
Signed in  yes
Stored in  OS keychain
Scopes     trade, account_manage, offline_access
Expires    3 Dec 2026, 10:07 UTC
```

`Stored in` is `OS keychain` or the path of the credentials file. `Expires` is
in your local time zone, such as `GMT`, `BST` or `GMT+4`, and is left out when
the sign-in server didn't give an expiry. `Expires` and `expiresAt` show when
the sign-in expires: the refresh token's expiry when the CLI holds one, or the
access token's otherwise. A staging build adds `(staging)` after `Deriv` in the
first line. When you have no Options accounts yet, status adds the row
``Options accounts  none yet. Create a demo one with `deriv accounts create --type demo`.``
after `Signed in`. With `--output json` or `ndjson`, `login` and `status`
print this record instead:

| Field | What it holds |
| --- | --- |
| `signedIn` | `true` when the gateway accepts your token |
| `environment` | `production` or `staging`, the environment the CLI was built for |
| `source` | Where the token is stored: `keychain` or `file` |
| `scopes` | The scopes granted at sign-in, leaving out any name that isn't scope-shaped or overlaps the token, or the requested scopes when the sign-in server's reply has no `scope` field |
| `expiresAt` | When your sign-in expires, in UTC, or empty (`null`) when unknown |

`login` adds four fields, in the same form `deriv config list` shows their
values: `default_account` (the account's ID, or `null`), `real_trading` and
`allow_real_with_yes` (`true`, a list of account IDs, or `false`), and
`max_stake` (the limit as a number, `false` for no limit, or `null` when it
isn't valid). Each is `null` when the config file can't be read. Stdout then
holds only the record, and the three risk lines, from `You could lose` to the
Risk disclosure link, go to stderr.

When you're not signed in, `deriv auth status` exits `3` and contacts no
server. If the OS keychain can't be reached, such as over SSH on Linux, and the
credentials file holds no token, it also exits `3`, and first notes on stderr
that a token stored in the keychain wasn't checked.

`deriv auth logout` deletes the token stored on this computer. It first asks
Deriv's sign-in server to revoke the token. `deriv auth logout` also revokes
the refresh token. If that fails, it prints a
warning, still deletes the tokens and exits `0`; the token then works until it
expires. A stored sign-in that the CLI can't read, such as one an earlier
development build stored, is deleted without being revoked. Even when the
sign-in server revokes a token, the token may keep working on the Trading API
gateway until it expires.

Logout always removes the token from the credentials file. It reads the OS
keychain once, and:

- If the keychain holds a token, logout deletes it. If the delete fails, it
  says so and exits `1`.
- If the keychain is empty, there's nothing to delete there.
- If the keychain can't be reached, such as over SSH with no D-Bus or keyring
  service on Linux, logout removes any token from the file and exits `0`. It
  warns that it couldn't reach the keychain: if you signed in from a desktop
  session, run `deriv auth logout` there too.
- If the keychain can be reached but can't be read, refuses access (including
  on Linux), or can't be loaded, logout says a token may remain there and
  exits `1`.

When logout exits `1`, it doesn't say you're signed out. If the credentials
file can't be read, logout says so after any keychain problem, and you can
delete the file.

If this environment's stored sign-in can't be read, such as one an earlier
development build stored, commands that need it exit `1` and say to run
`deriv auth logout`, then sign in again. Logout deletes only this
environment's entry and keeps the other environment's. Delete the credentials
file only when the message says to, which happens when the file isn't a JSON
object.

```text
$ deriv auth logout
✓ Signed out of Deriv. Deleted the token from the OS keychain.
```

Any warning goes to stderr before that line. With `--output json` or
`ndjson`, logout prints `signedIn` `false` and the `environment`.

### Where the token is kept

The CLI keeps your token in the OS keychain, one entry for each environment.
It stores the token in a file only outside macOS and Windows (such as on
Linux) when no keyring service can be reached, such as over SSH with no D-Bus.
Only you can read the file (mode `0600`, in a folder with mode `0700`), and the
CLI prints a one-line warning that names it.

If the keychain refuses access, including on Linux when the keyring is locked
or you dismiss its unlock prompt, sign-in stops with "The OS keychain refused
access. Unlock it or allow access, then try again." and exits `1`. If the
keychain's native module can't load, sign-in stops with "The OS keychain
couldn't be loaded." and exits `1`. In both cases the CLI writes no file and
revokes the token. On macOS, the refusal message also says to run
`security unlock-keychain` first in an SSH session.

When reading the keychain fails (it refuses access, can't load, or fails
another way) and this environment has a token in the credentials file,
signed-in commands use that file token. With no file token, they exit `1`
with the keychain's error.

The credentials file, when there is one, is here:

| System | File |
| --- | --- |
| Linux and macOS | `$XDG_CONFIG_HOME/deriv/credentials.json`, or `~/.config/deriv/credentials.json` |
| Windows | `%APPDATA%\deriv\credentials.json` |

The CLI never prints your token or your refresh token or puts them in an error
message. It sends your token only to the Trading API gateway, except that a
browser sign-in token is sent to Deriv's sign-in server to revoke it: when you
log out, when sign-in can't store it, and when the account list returns `401`
or `403`. A refresh token is sent only to Deriv's sign-in server, at
`/oauth2/token` to refresh the access token and at `/oauth2/revoke` to revoke
it. Both tokens are also revoked when a refresh can't store the new ones, and
your earlier sign-in's tokens when you sign in again. A revoked token may keep
working until it expires.

## Account commands

These commands need you to sign in (see "Sign-in"). They use your Options
accounts on the Trading API gateway.

| Command | What it does | Options (default) |
| --- | --- | --- |
| `deriv accounts list` | Lists your Options accounts and marks the one commands use with `in_use` set to `true`. Shows that account first and includes a `real_trading` column. | |
| `deriv accounts create` | Creates a demo or real account and prints it | `--type demo\|real` (required), `--currency USD` (`USD`), `--group row` (`row`) |
| `deriv accounts use <id>` | Saves the account other commands use by default | |
| `deriv accounts reset-demo [<id>]` | Resets a demo account's balance | The account to reset (the account commands use) |
| `deriv balance` | Shows the account's balance | `--follow` shows balance changes as they happen |
| `deriv portfolio` | Lists your open positions | |
| `deriv statement` | Lists your transactions | `--limit <n>` from 1 to 999 (`100`), `--offset <n>`, `--from yyyy-mm-dd`, `--to yyyy-mm-dd`, `--action buy\|sell\|deposit\|withdrawal` |
| `deriv profit-table` | Lists your closed contracts and their profit or loss | `--limit <n>` from 1 to 500 (`50`), `--offset <n>`, `--from yyyy-mm-dd`, `--to yyyy-mm-dd`, `--sort asc\|desc` (`desc`) |

For example:

```bash
deriv accounts list
deriv accounts use ROT90000002
deriv statement --from 2026-11-01 --to 2026-11-05 --action buy
deriv balance --follow --account DOT90000001 --output ndjson
```

`--limit` takes up to 999 records for `statement` and up to 500 for
`profit-table`, the most the API returns. `--from` and `--to` are days in
UTC: `--from` starts at 00:00:00 on that day and `--to` ends at 23:59:59.
`--from` must be on or before `--to`. An invalid
value exits `2` before the CLI reads your token or contacts any server.

`deriv accounts create` needs the `account_manage` scope. If your token
doesn't have it, the command exits `4` and names the scope when the API gives
it, or says the request was refused when it names none. It doesn't make the
new account your default. It prints the account record: the Deriv API sends a
new account as a list of one record and an account that already exists as one
record. When the API sends one record for an account that already exists, the
command still prints the record and exits `0`, and writes
`You already have a demo account, so no new account was created.` (or `real`
for `--type real`) to stderr. If `data` is a list with zero or multiple
records, the command prints the list, writes "Run `deriv accounts list` to see
your accounts." to stderr and exits `0`. For an empty list in table format,
the command writes `No results.` to stderr before the hint and leaves stdout
empty. If the Deriv API creates the account but its reply has no `data`, the
command exits `0`, prints the type, currency and group you asked for, and
writes "The Deriv API didn't return the new account's ID.
Run `deriv accounts list` to see it." to stderr. It writes no REAL banner
then, because the ID isn't known.

When you have no Options accounts yet, `deriv accounts list` exits `0`. In a
terminal, it prints
``You have no Options accounts yet. Create a demo one with `deriv accounts create --type demo`.``;
with `--output json` it prints `[]`, and with `ndjson` nothing. Every command
that needs an account, such as `deriv balance`, `deriv trade` or
`deriv accounts use`, exits `1` with
``This Deriv user has no Options accounts yet. Create one with `deriv accounts create --type demo`.``
`deriv accounts create` keeps working, so you can create your first account.

### Choosing the account

A command that names no account uses the account saved with
`deriv accounts use`, or else your demo account, so a saved real account
replaces the demo account. A command that uses an account chooses it in this
order:

1. The account you pass with `--account <id>`. Commands that don't act on an
   account ignore it.
2. The account you saved with `deriv accounts use <id>`.
3. Your demo account, if you have exactly one active demo account.

`deriv accounts use` saves the account as `"default_account"` in the config
file, `config.json`, in the same folder as `credentials.json` (see "Where the
token is kept"). The file is one JSON object with flat keys, and it also holds
the trade settings (see "Real-money trading"):

```json
{
  "default_account": "ROT90000002",
  "real_trading": ["ROT90000002"]
}
```

The file holds account IDs and settings only, never a token. A build for
internal testing uses its own file, such as `config.staging.json`, so its
settings never apply to the published CLI. `deriv accounts use` keeps every
other key it finds in the file, and numbers keep the digits you wrote. If the
file can't be read, isn't valid JSON, isn't a JSON object, or its
`default_account` isn't a string, a command that needs the saved account
exits `1`, names the file and says what's wrong, for example that it isn't
valid JSON. Fix the file first, which keeps your settings, such as
`"real_trading"`; delete it only as a last resort, then run
`deriv accounts use` again. `deriv accounts use` doesn't change a file that
isn't valid JSON: it exits `1` with the same message, so a missing comma
never loses your settings. It replaces a file it can't read or that is valid
JSON but isn't a JSON object; if only `default_account` has the wrong shape,
it replaces that key and keeps every other key. If `deriv accounts use` can't
write the file, it exits `1` and names it. With `--output json` or `ndjson`,
it prints `account_id` and `account_type`:

```json
{"account_id":"ROT90000002","account_type":"real"}
```
`deriv accounts list` still
lists your accounts, marks none as in use, and writes a warning that names
the file, says what's wrong, and says to fix it and delete it only as a last
resort. A command given `--account` doesn't read the file to choose the
account. `deriv accounts list` still writes the warning when it can't read the
file for `real_trading`, also with `--account`. `deriv accounts list` and
real-account trades still read it for the trade settings (see "Real-money
trading").

`deriv accounts list` prints the account the other commands would use first,
with `in_use` `true`, and the others in the order the API sent them. Its
`real_trading` column is `true` or `false` for each real account and empty for
a demo account. In a table, when real-money trading is off for a real account
and the config file can be read, it also writes a line to stderr that names those accounts, points to
`deriv config list` and links to "Real-money trading":

```text
Trades on ROT90000002 are refused because real_trading is false. Run `deriv config list` to see your settings, and see https://github.com/deriv-com/deriv-trading-cli#real-money-trading to turn it on.
```

Given an `--account` that isn't an active account, it exits `2`. Without
`--account`, if the CLI can't choose an account, it lists your accounts with
none marked. If that's because the saved account isn't active any more, it
also writes a warning that names the account; run `deriv accounts use` with
another account.

The CLI checks the account against your account list, and exits `2` and says
what to do next when:

- no active account has the ID you passed with `--account` or to
  `deriv accounts use`;
- the saved account isn't active any more;
- you have no active demo account: run `deriv accounts create --type demo`;
- you have several active demo accounts: choose one with `--account` or
  `deriv accounts use`.

`deriv accounts reset-demo` resets demo accounts only. Given a real account,
it exits `2` and sends no reset request. Give the account once, as its
argument or with `--account`: if you give both with different IDs, it exits
`2` and sends no request.

### Real accounts

Every record that `balance`, `portfolio`, `statement`, and `profit-table` print
starts with `account_id` and `account_type` (`demo` or `real`), so you can
always see which account the data is from. When stderr is a terminal, every
account command that acts on a real account writes this line to stderr once:
`balance`, `portfolio`, `statement`, `profit-table`, the `deriv trade`
commands (`buy`, `sell`, `cancel`, `update`, and `watch`), `deriv accounts use`
with a real account, `deriv accounts list` when the account it marks in use
is real, and
`deriv accounts create --type real`, naming the new account when the reply
holds exactly one account with its ID:

```text
Using REAL account ROT90000002: real money.
```

### The account session

`balance`, `portfolio`, `statement`, `profit-table`, and the `deriv trade`
commands ask the gateway for a one-time session address for the account, then
connect to it. Each command gets a new address, sends all its requests over
that one connection, closes it when it ends, and never stores or prints the
address. The CLI connects only when
the address is on the Trading API gateway, at the path for the account's type
(demo or real), its query is exactly `otp=<value>` with a non-empty value,
with no other pair and no stray `&`, and it has no fragment (`#…`);
otherwise, it exits `1` without connecting.

Each request waits up to 15 seconds for a reply. An account command makes up
to three requests in a row (the account list, the session address and the
WebSocket request), so it can wait up to about 45 seconds in all.
`deriv balance --follow` waits for the first two requests, then streams balance
updates without a reply timeout. When the Deriv API closes the connection at
its 1-hour limit, the stream exits `1`. Run `deriv balance --follow` again to
keep following. Include the same `--account <id>` if you supplied one. Errors,
timeouts, and replies the CLI can't read behave as for the public commands,
and amounts keep the digits the API sent, so `-10.50` is never printed as `-10.5`.

## Trading

### Built-in safety

Real-money trading is off until you turn it on. Each real trade, and each
stake in an automated run, is capped at 500.00 in the account's currency by
default. The limit applies to each stake. When a run has a stop loss, Deriv
stops it once the loss reaches that threshold. The last stake can take the
loss above it. An automated run keeps trading on Deriv's server until it
stops or you stop it, even if you close the terminal. Run
`deriv config list` to see these settings.

`deriv --help` ends with the same paragraph, and its JSON help holds it as
`safety`.

### Trade commands

These commands need you to sign in. A command that names no account trades on
the account saved with `deriv accounts use`, or else on your demo account.

| Command | What it does | Options (default) |
| --- | --- | --- |
| `deriv trade buy <symbol>` | Prices a contract, then buys it at that price | The `deriv quote` options except `--currency` (the account's currency is used), plus `--take-profit <amount>` and `--stop-loss <amount>` (the Deriv API decides which contract types take them), `--deal-cancellation 5m\|10m\|15m\|30m\|60m` (Multipliers), `--dry-run`, and `--yes` |
| `deriv trade sell <contract_id>` | Sells a contract | `--price <min>` (the market price), not Multipliers or Accumulators, `--yes` |
| `deriv trade cancel <contract_id>` | Cancels a Multipliers contract during its deal cancellation period. On a real account, the card shows the time left to cancel | `--yes` |
| `deriv trade update <contract_id>` | Sets or removes a contract's take profit and stop loss | `--take-profit <amount>`, `--stop-loss <amount>`, `--no-take-profit`, `--no-stop-loss`, `--yes`; or `--history` to list past changes |
| `deriv trade watch <contract_id>` | Shows a contract's updates until it closes | |

For example, on your demo account:

```bash
deriv quote R_100 --type CALL --amount 10 --duration 5t
deriv trade buy R_100 --type CALL --amount 10 --duration 5t --dry-run
deriv trade buy R_100 --type CALL --amount 10 --duration 5t
deriv trade watch 250331908408 --output ndjson
deriv trade sell 250331908408
```

In a `table`, `deriv trade watch` shows `account_id`, `account_type`,
`contract_id`, `status`, `currency`, `buy_price`, `bid_price`, `profit`,
`profit_percentage`, `current_spot`, `current_spot_time`, `entry_spot`,
`barrier`, `high_barrier`, `low_barrier`, `current_spot_high_barrier`,
`current_spot_low_barrier`, `growth_rate`, `tick_count`, `tick_passed`,
`limit_order`, `cancellation`, `exit_spot`, `exit_spot_time`, `sell_time`,
`is_valid_to_sell` and `validation_error` (why the contract can't be sold, when
the API gives a reason), plus `sell_price` once the contract has closed. A field
shows only when the API sends it with a value, not `null`. Use `--output json`
or `ndjson` to get the full record.

If the API closes the connection at its 1-hour limit while you're watching an
open contract, `deriv trade watch` exits `1`. Run `deriv trade watch <contract_id>`
again to keep following the contract. Include the same `--account <id>` if you
supplied one.

`deriv trade buy` takes the same contract options as `deriv quote`, so you can
buy a contract you priced by changing only the command. It checks the options
before it contacts any server: Multipliers (`MULTUP`, `MULTDOWN`) need
`--multiplier`, Accumulators (`ACCU`) need `--growth-rate`, and every other
type needs `--duration`. The API judges anything else. `--dry-run` shows the
price and buys nothing, on any account. On a real account, it also checks your
settings with the same `--yes` and terminal: when the same `buy` without
`--dry-run` would be refused, it writes one note to stderr, in every format,
for example:

```text
Note: without --dry-run, this buy would be refused: the price 600.00 USD is above your stake limit of 500.00 USD. Run `deriv config list` to see all your settings.
```

The printed price and the exit code stay the same, so a script can use
`--dry-run` to check a trade first.

A trade on a demo account goes ahead with no question. On a real account:

- Real-money trading must be on for the account (`real_trading`), or the
  command exits `2` and says how to turn it on.
- In a terminal, the CLI writes a card to stderr before it trades, then asks
  its last line. For example, for a `buy`:

  ```text
  REAL MONEY · Account ROT90000002
    Buy CALL on Volatility 100 Index
    Stake 10.00 USD · Payout 19.55 USD · 5 ticks
    Maximum loss: 10.00 USD (your full stake)
  Place this trade with real money? (y/N)
  ```

  The `buy` card shows a live quote: its stake, payout, and maximum loss
  follow the latest price while the question waits, and `y` buys at the price
  on the card. A price that rises above `max_stake` refuses the buy.

  With `--deal-cancellation`, the price includes the deal cancellation fee,
  so the card shows the stake and the fee apart:

  ```text
  REAL MONEY · Account ROT90000002
    Buy MULTUP on Volatility 100 Index
    Stake 10.00 USD · Multiplier x100 · Deal cancellation 60m (fee 4.16 USD)
    Maximum loss: 14.16 USD (your stake and the deal cancellation fee)
  Place this trade with real money? (y/N)
  ```

  When Deriv's server doesn't send the fee on its own, the card shows the
  price, which includes the fee:

  ```text
  REAL MONEY · Account ROT90000002
    Buy MULTUP on Volatility 100 Index
    Price 10.45 USD · Multiplier x100 · Deal cancellation 60m
    Maximum loss: 10.45 USD (your stake and any deal cancellation fee)
  Place this trade with real money? (y/N)
  ```

  The symbol's name comes from Deriv's public market data; when it can't be
  found, the card shows the symbol, such as `R_100`. `sell`, `cancel` and
  `update` show a card for the contract, with what you get for it, the stake
  deal cancellation returns, or each take profit and stop loss change. The
  `sell` card follows the market price and the profit or loss while the
  question waits, and `y` sells at the market price. The `sell` card's profit
  or loss is what you get less what you paid for the contract, deal
  cancellation fee included. `deriv trade watch`, the tables and the JSON
  keep the API's `profit`, which leaves the fee out. While the contract can't
  be sold, the `sell` card shows why in place of the question, and the
  question comes back once it can. With `--price` on any other contract, such
  as Rise/Fall, Turbos or Vanillas, the card shows that lowest price instead
  and stays fixed; Multipliers and Accumulators always sell at the market
  price, so their card says `--price` doesn't apply. `--price 0` is the same
  as no `--price`.
  For a contract with deal cancellation, the `cancel` card follows the contract
  while the question waits and shows the time left to cancel. When the deal cancellation period ends, the command
  exits `1` and nothing is sent. On a real account, a `cancel` of a contract
  that can't be cancelled, because it has no deal cancellation or its period
  has ended, exits `1` before the card and nothing is sent. A value
  from Deriv's server that isn't a plain symbol, contract type or amount is
  left out of the card. When no plain currency code is available, from the
  contract or the account, no card is shown and the command exits `1` with
  nothing sent. An account list in which an account ID or account type holds a
  control or format character is read as unreadable. Only `y` or `yes` goes ahead. Any other answer, Enter,
  or Ctrl+C exits `1` and writes "Cancelled. Nothing was traded." with no `Error:`
  prefix in `table` output.

  The Deriv API closes connections after 1 hour. If the connection expires
  while a REAL MONEY card is waiting for your answer, the card closes and the
  command exits `1` with "Nothing was traded."
- With no terminal, the command exits `2` unless you pass `--yes`. `--yes`
  works on every real account by default, unless `allow_real_with_yes` turns
  it off for the account. To confirm every real-account trade in a terminal,
  set `"allow_real_with_yes": false`, or a list of the account IDs where `--yes`
  may skip the question. Then `--yes` is refused on the other accounts.
- The first `--yes` trade on an account newly in `allow_real_with_yes` writes
  this warning to stderr, once, in every output format:

  ```text
  Warning: --yes is placing real-money trades on ROT90000002 without asking.
  Scripts and AI agents using this setting can lose all the money in this
  account. To stop it, remove ROT90000002 from allow_real_with_yes in
  /home/you/.config/deriv/config.json. This warning shows once.
  ```

  With `"allow_real_with_yes": true`, or no `allow_real_with_yes` in the
  file, one warning names all your real accounts instead, and shows once
  until the setting stops being on for all of them. It ends "To stop it, set
  allow_real_with_yes to false in <path>." The
  CLI remembers which warnings it has shown in `yes-warned.json` next to
  `config.json` (`yes-warned.<environment>.json` in internal builds). An
  account you remove from the setting and add again is warned again, once a
  real-account command has run in between. `--dry-run` and demo accounts
  write no warning. Deleting the file only makes the warnings show again;
  signing in and signing out delete it.
- A `buy` whose price is above the stake limit (`max_stake`, 500.00 by
  default, or none with `"max_stake": false`) exits `2` before it asks.

A refused trade exits `2` with the error code `trade_refused` (see "Exit
codes"), and its message ends with "Run `deriv config list` to see all your
settings." In table output, the error ends with that sentence, with no
`deriv --help` line. The help of `deriv trade buy`, `sell`, `cancel` and
`update` names these settings too.

`watch` and `update --history` move no money, so they need no setting and ask
nothing.

Each command sends its trade once and never sends it again. Ctrl+C before the
trade is sent trades nothing. Ctrl+C after the trade is sent exits `1` with
"Stopped waiting for the Deriv API's reply." and says the trade may have gone
through: run `deriv portfolio` or `deriv statement` to check. When no reply arrives in time after the trade is sent, or the
connection closes, the command says the trade may have gone through and exits
`1`.

### Real-money trading

Real-money trading is off until you turn it on. Once it's on, `--yes` works on
your real accounts unless you turn it off with `allow_real_with_yes`. These
settings protect you against mistakes, such as a script that runs on
the wrong account. They don't protect you against a program that can already
use your computer, because such a program can change the file too.

Terminal confirmation is there to prevent mistakes. A program can start the CLI
in a pseudo-terminal and answer `y` itself, so the question doesn't prove that
a person answered, and it doesn't stop an AI agent from trading. A program on
the same machine can also edit `config.json`. Leave `real_trading` off for an
account and the CLI can't trade on it. `"allow_real_with_yes": false` only turns
off `--yes`, so every real trade asks in a terminal, which a program can still
answer.

Until you turn real-money trading on, a real-account trade stops with:

```text
Real-money trading is turned off for ROT90000002, so nothing was traded.
To turn it on, edit /home/you/.config/deriv/config.json and set either:

  "real_trading": ["ROT90000002"]    (listed accounts only)
  "real_trading": true               (all your real accounts)

You only need to do this once. For details, see https://github.com/deriv-com/deriv-trading-cli#real-money-trading
Run `deriv config list` to see all your settings.
```

The message says "create" instead of "edit" when the file doesn't exist yet.
If `"real_trading"` is in the file with a value that isn't valid, the message
also says why. With `--yes`, when `"allow_real_with_yes"` is off for the
account, it also says that `--yes` needs it.

To turn it on, do this once:

1. Open `config.json` in the folder that holds `credentials.json`. Create the
   file if it isn't there. Internal builds use `config.<environment>.json`,
   such as `config.staging.json`, in the same folder. The refusal message
   names the exact file to edit.

   | System | File |
   | --- | --- |
   | Linux and macOS | `$XDG_CONFIG_HOME/deriv/config.json`, or `~/.config/deriv/config.json` |
   | Windows | `%APPDATA%\deriv\config.json` |

2. Add `"real_trading"`. A list of account IDs turns it on for those accounts
   only; `true` turns it on for all your real accounts, including ones you
   open later. For example, this file:

   ```json
   {
     "default_account": "ROT90000002"
   }
   ```

   becomes:

   ```json
   {
     "default_account": "ROT90000002",
     "real_trading": ["ROT90000002"]
   }
   ```

3. `--yes` lets scripts trade on a real account without the question, and
   works by default. To confirm every real-account trade instead, add
   `"allow_real_with_yes": false`, or a list of the account IDs where `--yes`
   may skip the question. To change the stake limit, add `"max_stake"` with an amount in quotes, such as
   `"max_stake": "1000.00"`, or a plain number, such as
   `"max_stake": 1000.00`. Either way, the CLI keeps the digits you wrote. The
   limit applies to the price, not the payout: a `buy` whose price is above
   it is refused. It applies to each stake of a run too: `deriv auto start`
   and `deriv auto resume` keep every buy in the run at or below it, through
   the strategy's `max_stake` parameter. To remove the limit, set
   `"max_stake": false`. Leaving
   `"max_stake"` out keeps the limit at 500.00, and any other value, such as
   the text `"false"`, stops every real-account `buy` and run with a message
   that says how to fix it.

4. Save the file. The settings stay until you change them, also after
   `deriv accounts use`. Signing in and signing out reset them, as described
   after the settings table.

5. Run `deriv config list` to check your change: each setting you added
   shows `source` `file` with no `problem`. Then run the trade again.

To turn real-money trading off again, remove `"real_trading"` or set it to
`false`. Any value other than `true` or a list of account IDs, such as the
text `"true"`, counts as off.

| Setting | What it does | Default |
| --- | --- | --- |
| `real_trading` | Lets the CLI trade on the listed real accounts, or on all of them with `true` | Off |
| `allow_real_with_yes` | Lets `--yes` skip the question on all your real accounts with `true`, on the listed ones only, or on none with `false` or `[]` | On (`true`) |
| `max_stake` | The highest price a real-account `buy` may pay, and the highest stake each buy of a `deriv auto start` or `deriv auto resume` run may pay, in the account's currency, or `false` for no limit | `500.00` |

No option or environment variable changes these settings. If `config.json`
can't be read, a real-account trade exits `1`, names the file and says what's
wrong. For a JSON syntax error, such as a missing comma or quote, correct it:
fixing the file keeps your settings. Delete the file only as a last resort,
because that puts every setting back to its default.

`deriv auth login` and `deriv auth logout` reset the settings to the defaults,
so another user's account IDs never carry over: they replace the build's
config file with `{}`. That means no default account, real-money trading off,
`--yes` on for all real accounts, and the 500.00 stake limit. They also delete
the record of which `--yes` warnings were shown (`yes-warned.json`), so the
next `--yes` trade on a real account warns again. When there's no file, they
create none. A file that isn't valid JSON is reset too, and sign-in and
sign-out still work. Sign-in resets the settings before it opens the browser:
if a file can't be replaced or deleted, it exits `1`, doesn't sign you in,
and names the file to delete or make writable. Sign-out still signs you out
and warns. After signing in, turn real-money trading on again if you need it.

### Checking your settings

`deriv config list` shows each setting in effect, where it comes from, and the
file it's in. `deriv config get <key>` shows one setting, where `<key>` is
`default_account`, `real_trading`, `allow_real_with_yes` or `max_stake`. Both
are read-only. Only three commands change the file: `deriv accounts use`,
which saves `default_account`, and sign-in and sign-out, which reset it.
There's no command to set any other value, so turning on real-money trading
stays a deliberate edit of the file.

`--yes` works on a real account by default, because `allow_real_with_yes` is
on for all real accounts when it isn't in the file. To turn `--yes` off on
real accounts, set `"allow_real_with_yes": false`. To allow it only on some,
set it to a list of account IDs, such as `["ROT90000002"]`.

`deriv config get path` prints only the config file's path, so you can open it
with `$EDITOR "$(deriv config get path)"`. With `--output json` it prints
`{"path":"<path>","file_exists":<true or false>}`. It doesn't create the file
or read what's in it, so it works even when the file isn't valid JSON.

Each setting has a `value` (the value in effect), a `source` (`file` when the
key is in the file, `default` when it isn't) and a `problem`, which says why a
value in the file isn't valid and what it does, or is empty. When you're
signed in, `deriv config list` also shows the settings in effect for each
active real account. Signed out, it still shows the file's values, and writes
"Sign in with `deriv auth login` to see the settings for each real account."
to stderr. For example:

```text
key                  value        source   problem
default_account      ROT90000002  file
real_trading         ROT90000002  file
allow_real_with_yes  true         default
max_stake            500.00       default

account_id   currency  real_trading  allow_real_with_yes  max_stake
ROT90000002  USD       true          true                 500.00 USD (default)
ROT90000007  USD       false         true                 500.00 USD (default)

Settings file: /home/you/.config/deriv/config.json
```

The accounts table has the columns `account_id`, `currency`, `real_trading`,
`allow_real_with_yes` and `max_stake`. Its `max_stake` is `none` when
`"max_stake"` is `false`, and `invalid` when the value isn't valid. The last
line adds ` (not created yet)` when there's no file. In a table, the command
then writes how to change a setting to stderr, so `deriv config list > file`
keeps only the listing:

```text
To change a setting, edit this file and set the key, for example "max_stake": 1000.00.
See https://github.com/deriv-com/deriv-trading-cli#real-money-trading.
```

When there's no file yet, the first line is
`To change a setting, create this file with the key, for example {"max_stake": 1000.00}.`
`json` and `ndjson` don't write these lines: `path` and `file_exists` already
say where the file is.

A `problem` says what to write instead, for example
`Write an amount such as 1000.00 or "1000.00"` for an invalid `max_stake`, or
`Use true or a list of account IDs; "true" in quotes is text` for
`"real_trading": "true"`. When you're signed in, `deriv config list` also
checks the account IDs listed in `real_trading` and `allow_real_with_yes`.
For each one that isn't one of your real accounts, such as a typo or a
placeholder copied from these docs, the `problem` says, for example:

```text
"ROT9000002" isn't one of your real accounts. Run `deriv accounts list` to see them.
```

The setting still applies as written, so trading stays off for an account
that isn't listed. In `--output json`, the same text is in the setting's
`problem` field. Signed out, the IDs aren't checked. If the file can't be
read, both commands exit `1`
and say what's wrong, except `deriv config get path`, which doesn't read the
file.

A script or an agent can run `deriv config list --output json` before it
trades. It prints one record with `path`, `file_exists`, `settings` and
`accounts` (`null` when signed out), with `max_stake` as a number that keeps
its digits, `false`, or `null` when it isn't valid. `deriv config get` reads
only the file and contacts no server:

```json
{
  "key": "max_stake",
  "value": 500.00,
  "source": "default",
  "problem": null,
  "path": "/home/you/.config/deriv/config.json"
}
```

## Automated trading

A run is a strategy that Deriv's server carries out for you. It buys contracts
from one template again and again, and the strategy may change the stake
between rounds. A run keeps buying on Deriv's server after the command ends,
until it stops by itself or you run `deriv auto stop <run_id>`.

Every command except `deriv auto strategies` needs you to sign in. A command
that names no account uses the account saved with `deriv accounts use`, or
else your demo account. Each run record starts with `account_id` and
`account_type`, and money keeps the digits the API sent.

| Command | What it does | Options |
| --- | --- | --- |
| `deriv auto strategies [<strategy_id>]` | Lists the strategies, or shows one strategy's parameters. No sign-in needed | |
| `deriv auto start <strategy_id> <symbol>` | Starts a run | `--type <type>` (required), `--duration`, `--barrier`, `--barrier2`, `--multiplier` (Multipliers only), `--growth-rate`, `--take-profit` and `--stop-loss`, as for `deriv trade buy`; `--amount <amount>`, the strategy's `initial_stake`; `--param <name>=<value>` (repeat it) and `--params '<json>'`; `--follow`, `--dry-run` and `--yes` |
| `deriv auto list` | Lists your runs | |
| `deriv auto get <run_id>` | Shows a run | `--follow` shows its updates until it stops |
| `deriv auto pause <run_id>` | Pauses a run | |
| `deriv auto resume <run_id>` | Resumes a paused run | `--yes` |
| `deriv auto stop <run_id>` | Stops a run | |

For example, on your demo account:

```bash
deriv auto strategies
deriv auto strategies martingale
deriv auto start martingale R_100 --type CALL --duration 5t --amount 10.00 --param take_profit=20 --param stop_loss=50.00 --dry-run
deriv auto start martingale R_100 --type CALL --duration 5t --amount 10.00 --params '{"take_profit":"20","stop_loss":"50.00"}' --follow
deriv auto list
deriv auto get r1 --follow --output ndjson
deriv auto pause r1
deriv auto resume r1
deriv auto stop r1
```

`deriv auto strategies martingale` shows one row per parameter, with its
`name`, `type`, whether it's `required`, and its `description`. With
`--output json`, it prints the strategy's `parameters` schema as the API sent
it.

The strategy parameters come from `--params`, then each `--param`, then
`--amount`. `--amount` is the strategy's `initial_stake`. The run's
`initial_stake`, from `--amount`, `--param` or `--params`, is also sent as the
contract template's `amount`, so it must be an amount such as `10` or `10.50`.
Otherwise, `deriv auto start` exits `2` before it signs in, on every account
and with `--dry-run` too. Every run's template holds `basis` `stake`, and a run
with no `initial_stake` gets no `amount`. A `--param` value is typed by the
strategy's schema, so `--param stop_loss=50.00` is sent as the text `"50.00"`
and `--param multiplier=2.50` as the number `2.50`. Give a parameter once: the
same name in `--param` and `--params`, or `--amount` with an `initial_stake`
parameter, exits `2`. Give `--params` once too, with every parameter in the one
JSON object, so a second `--params` exits `2` instead of dropping the first
one.

Before it signs in, `deriv auto start` checks the strategy ID, that the
strategy supports the contract type, and the parameters against the strategy's
schema, so a typo never reaches your account. It then checks the whole request
against the `auto_start` schema. A failed check exits `2` and names the
problem, such as
"The strategy needs the parameters `unit`, `take_profit` and `stop_loss`.". A
strategy the Deriv API lists with no contract types can't be started at all.
`--dry-run` makes every check and prints the request it would send, without
starting the run, on any account. Use it on its own: `--follow` has nothing to
follow, so `--dry-run --follow` exits `2`.

`--take-profit` and `--stop-loss` apply to each contract, and the Deriv API
decides which contract types take them. The strategy's `take_profit` parameter
sets the profit target that stops the run. When a strategy has `stop_loss`,
Deriv's server stops the run once the loss reaches that threshold. The last
stake can take the loss above it.

`--multiplier` is the contract's multiplier, for Multipliers only. On any
other contract type the command exits `2` with "--multiplier works with
Multipliers only. For a strategy's multiplier, use --param
multiplier=<value>.", so a strategy's own `multiplier` parameter, such as
Martingale's, is never mistaken for the contract's.

`deriv auto start` and `deriv auto resume` follow the rules of
[Real-money trading](#real-money-trading): `real_trading`,
`allow_real_with_yes`, the question in a terminal, the one-time `--yes`
warning, and `--yes`. In a terminal, the CLI writes a card to stderr and asks
its last line, for example:

```text
REAL MONEY · Account ROT90000002
  Start martingale on Volatility 100 Index · CALL · 5 ticks
  Stake from 10.00 USD up to 500.00 USD per contract
  Stops after a total loss of 50.00 USD or a total profit of 20.00 USD
This run keeps trading real money until it stops or you stop it.
Start this run with real money? (y/N)
```

The `start` card also lists every other strategy parameter the run sends, such
as `Stake grows x10 after a loss` or `Up to 20 contracts`, while the `resume`
card doesn't.

A strategy parameter that holds a Deriv one-time session URL with a non-empty
OTP is refused with exit `2` and "A strategy parameter holds a one-time session
URL, so the CLI won't show or send it.". It's refused on demo and real
accounts, with or without `--yes` or `--dry-run`, before any start card,
question or `--dry-run` output and before anything is sent. Here "sent" means
the `auto_start` request with the parameters: the strategy list and account
lookups are requests made before the check, and they carry no
parameter. This usage error takes
precedence over the `--dry-run` record. The check uses the same bounded
decoding as the mixed secret check (up to eight single decoding steps, at most
64 spellings), so it's guaranteed for a URL under every chain of up to four
mixed encodings and may miss a deeper one. An address with an empty OTP isn't
a session URL. On a real account in a terminal, the line that names the
account may already be on stderr, and it holds nothing from the parameters.

The `resume` card names the run, such as `Resume run r1: martingale on
Volatility 100 Index · CALL`, followed by the duration and contract terms the
paused run holds, in the order of the `start` card, such as `· 5 ticks ·
Barrier +0.50 · Multiplier x100 · Take profit 5 USD per contract`, keeping
their digits as the run holds them. A duration with no unit shows as
`Duration <n>`, such as `· Duration 5`. It then shows the stakes and stops the
paused run holds, and adds `Stop it any time: deriv auto stop r1` before
`Resume this run with real money? (y/N)`. After a run starts, on every
account, `deriv auto start` writes `Run <run_id> started. Stop it any time: deriv auto stop <run_id>`
to stderr.

Any answer other than `y` or `yes`, Enter, or Ctrl+C exits `1` and writes
"Cancelled. Nothing was started." (or "Nothing was resumed.") with no `Error:`
prefix in `table` output.

The refusals say the same as a trade's, in the run's words: "Real-money
trading is turned off for ROT90000002, so nothing was started." and "A
real-account run needs confirmation in a terminal, so nothing was started.".
`deriv auto resume` says "resumed".

On a real account, the CLI keeps every buy in the run at or below `max_stake`
(500.00 by default). Deriv's server applies the strategy's `max_stake`
parameter to each contract. It limits each stake, not the run's total.

`deriv auto start` reads the strategy's `parameters` schema:

- The `initial_stake` must be within the limit. When the schema has an
  `initial_stake` property, you have to give it, because the CLI can't check a
  first stake that the server chooses.
- When you give no `max_stake` parameter, the CLI sends one set to the limit.
  For a `max_stake` the strategy takes as a whole number, it sends the limit
  without its fraction, and a limit such as `"499.50"` is refused instead. The
  parameters it sends are checked against the strategy's schema again, so a
  limit the strategy doesn't allow exits `2` instead of being sent.
- A `max_stake` parameter above the limit, or one the CLI can't compare with
  it, is refused, and the CLI says how to change the limit.
- A `max_stake` parameter of 0, or one below the `initial_stake`, is refused,
  because the strategy reads 0 as no limit and needs `max_stake` to be at
  least the `initial_stake`.
- A strategy with no `max_stake` parameter works only on demo, unless
  `"max_stake": false`, because the CLI can't keep it within the limit.
- `"max_stake": false` removes the limit and all these checks, as it does for
  `buy`.
- A stake limit of 0, such as `"max_stake": "0"`, is refused, because the
  strategy would read a `max_stake` of 0 as no limit.

`deriv auto resume` has no schema to read, so it checks the paused run's own
parameters: a run that holds no `max_stake` is refused, an `initial_stake`
or `max_stake` above the limit is refused, and so is a `max_stake` of 0 or
one below the run's `initial_stake`. A stake limit of 0 is refused here too.
With `"max_stake": false`, none of these checks apply, as for `start`. These
checks run again just before the resume is sent, so a `max_stake` lowered
below either of the run's stakes, made invalid or set to 0 while the run is
looked up or while the question waits refuses the resume with nothing sent.

A refused run exits `2` with the error code `trade_refused`. With `--dry-run`,
a run that would be refused still prints the request and writes a note to
stderr, for example:

```text
Note: without --dry-run, this run would be refused: real-money trading is turned off for ROT90000002. Run `deriv config list` to see all your settings.
```

`deriv auto pause` and `deriv auto stop` reduce risk, so `pause` and `stop` ask
nothing on any account and need no setting. Contracts already open keep
running. Each sends its request once. When Deriv confirms the pause or stop,
the CLI prints the run record on stdout and writes `Run <run_id> paused.`
or `Run <run_id> stopped.` to stderr.

When no reply arrives in time or the connection closes after the CLI sends
the request, the command exits `1` and says
the run may have paused or stopped, so `deriv auto get <run_id>` shows what
happened. When the request never went out, it says "Nothing was sent: run
`deriv auto pause <run_id>` again." instead. When the CLI can't read the reply,
the command exits `1`, prints no record and says the same: the run may have
paused or stopped, so run `deriv auto get <run_id>` to check. When the reply
holds a secret, Deriv has accepted the request, so the command exits `0`, prints
no record and writes a note to stderr, so a script doesn't send it again: "The
Deriv API accepted the pause request, but its reply holds a secret, so the CLI
won't print it. Run `deriv auto get <run_id>` to check whether it paused."
(`stop` says the same for the stop request and "stopped".) When the run Deriv's
server sends back isn't the run you typed,
`pause` and `stop` exit `1`, print no record and say to run
`deriv auto get <run_id>` to check whether it paused or stopped. `deriv auto
get` does the same, with "The Deriv API sent a different run than run
<run_id>."

`deriv auto resume` resumes a paused run only. A run that is already running,
has stopped, or has any other status exits `1` with nothing sent. The CLI
checks and resumes the run you typed: when the run Deriv's server sends back
isn't that run, the command exits `1` with "The Deriv API sent a different run
than run <run_id>, so nothing was resumed.", asks nothing and resumes nothing.
Its messages, its question, its stake refusal and the note after the run
resumes all name the run by the ID you typed, and any amount by a currency
the CLI has checked. On every account, and before the stake checks, the CLI
checks the run's currency: the run's own, or else your account's. When it
isn't 2 to 20 letters and digits, the command exits `1` with "The Deriv API
sent a reply that the CLI can't read." and resumes nothing. Before the
real-account question, it checks the run's other details: its strategy,
symbol, contract type, duration, barriers, multiplier, growth rate, per-contract
take profit and stop loss, stakes, stop loss and take profit. A detail that is
`null` counts as absent and isn't shown. When one of them isn't a plain ID,
symbol, barrier, duration, duration unit or amount, the CLI can't show the question safely, so the command
exits `1` with the same message and resumes nothing. Only the question shows
those details, so this check applies to the real-account question alone: a
run on a demo account, or on a real account with `--yes`, resumes without it.

Each `start` and `resume` sends its request once and never sends it again.
When no reply arrives in time, the connection closes, or you press Ctrl+C
after the request is sent, the outcome is unknown and the command exits `1`:
`deriv auto list` shows whether the run started, and `deriv auto get <run_id>`
whether it resumed.

The run keeps going on Deriv's server even when the CLI can't show the reply.
When `start`'s new `run_id` isn't a run ID, or when `resume`'s reply is for a run
other than the one you typed, the command exits `1`, prints no record and says
how to see the run: "The run started, but the CLI can't read the Deriv API's
reply. Run `deriv auto list` to see it.", or the same for a resume with
`deriv auto get <run_id>`.

When the reply of `start` or `resume` holds a secret, Deriv has accepted the
request, so the command exits `0`, prints no record and writes a note to
stderr, so a script that retries on exit `1` doesn't start a second run. For
`start` the note is "The run started, but the Deriv API's reply holds a secret,
so the CLI won't print it. Run `deriv auto list` to see it, and
`deriv auto stop <run_id>` to stop it.", with `<run_id>` written as it is,
because the run ID came from the reply. For `resume` it is "The run
resumed, but the Deriv API's reply holds a secret, so the CLI won't print it.
Run `deriv auto get <run_id>` to see it.", then the line that says the run keeps
buying until it stops or you run `deriv auto stop <run_id>`. With `--follow`,
`deriv auto start` then writes the note and follows nothing. The read commands
(`list`, `get`, `get --follow` and `strategies`) still exit `1` when a reply
holds a secret.

Before the CLI starts sending the request, Ctrl+C ends the command at once and
nothing is sent, as it does for `deriv trade`. That covers signing in, reading
your accounts, opening the account session and the `auto_get` of `resume`. At
the question, Ctrl+C exits `1` with "Cancelled. Nothing was started." (or
"Nothing was resumed."). Once the request is queued on the connection, Ctrl+C
before it is written exits `1` with that same sentence, and so does a
connection that closes or can't be opened before it, with what went wrong
first: "Could not connect to the Deriv API at api.derivws.com within 15
seconds. Nothing was started.".

With `--follow`, `deriv auto get` and `deriv auto start` show each update of
the run, one JSON object per line in `json` and `ndjson`, until the run stops.
In a terminal, the CLI redraws a `table` in place, so
`deriv auto start --follow` writes its "Run <run_id> started. Stop it any time:
deriv auto stop <run_id>" note before the
first table. Ctrl+C ends only the stream: the run keeps going on Deriv's
server, and the CLI says to run `deriv auto stop <run_id>` to stop it.

`--follow` writes only updates for the followed run. A stream message with no
run record, or with a record for another run, is skipped. The stream ends when
the run's `status` is `stopped`, on an API error, when the connection closes,
or on Ctrl+C.

Once a run has started, `deriv auto start --follow` exits `0` even if
following fails, because the start already succeeded. The CLI
finishes the stream, writes nothing more to stdout, and says on stderr what
went wrong and how to see the run:

```text
Stopped following run r2: The connection to the Deriv API closed. The run started and keeps going on Deriv's server: run `deriv auto get r2` to see it, or `deriv auto stop r2` to stop it.
```

`deriv auto get --follow` exits `1` on the same failures, and so does
`deriv auto start --follow` when something fails before the run starts.

When the Deriv API closes the connection at its 1-hour limit,
`deriv auto get --follow` exits `1`. Run `deriv auto get <run_id> --follow`
again to keep following. Include the same `--account <id>` if you supplied
one. If the connection expires after `deriv auto start --follow` starts a
run, the command exits `0` and gives you the `deriv auto get <run_id> --follow`
and `deriv auto stop <run_id>` commands for that run. Both commands include the
original `--account <id>` if you supplied one. If the run ID starts with a
hyphen, put options before `--` and the ID after it, as in
`deriv auto get --follow -- -r2` or `deriv auto stop -- -r2`.

In a `table`, a run shows `account_id`, `account_type`, `run_id`, `status`,
`strategy_id`, `start_time`, `stop_time`, `stop_reason`, `total_stake` and
`total_payout`. Use `--output json` or `ndjson` to get the full record.

## Generic API calls

`deriv api` sends one call that has no command of its own. It sends only the
calls on the CLI's confirmed endpoint list, and checks each payload against
the call's schema before it sends anything.

| Command | What it does | Options |
| --- | --- | --- |
| `deriv api ws <payload>` | Sends a JSON payload on the Deriv API WebSocket and prints the reply | The payload as JSON, `-` or `@<file>` |
| `deriv api rest <method> <path>` | Sends a `GET` or `POST` request to the Deriv API gateway and prints the reply's `data` | `--body <json>` for a `POST`, also as `-` or `@<file>` |
| `deriv schema [<call> \| <METHOD> <path>]` | Lists the confirmed calls, or shows one call's request and response schema | `deriv schema <METHOD> <path>` for a REST request |

For example:

```bash
deriv api ws '{"time":1}'
deriv api ws '{"portfolio":1}' --output json
deriv api ws '{"ticks":"R_100","subscribe":1}' --output ndjson
deriv api rest GET /trading/v1/options/accounts
deriv api rest GET /v1/health
deriv schema
deriv schema proposal --output json
```

Public calls, such as `time`, `ticks`, `proposal` and `trading_times`, use the
public WebSocket. They need no sign-in, and `--account` is ignored. Account
calls, such as `balance`, `portfolio`, `statement` and
`proposal_open_contract`, need you to sign in. They use the account that
`--account` names, or the one saved with `deriv accounts use`, or else your
demo account, and print `account_id` and `account_type` first in each record,
unless the reply already holds a field of that name, which keeps the API's value.
`deriv api rest` needs you to sign in, except `deriv api rest GET /v1/health`,
which checks the service with no sign-in and sends no token. It prints
`{"status": 200, "body": "OK"}` when the service is up.

The CLI adds `req_id` itself, so leave it out of the payload. A payload with
`"subscribe": 1` streams one record per reply until you press Ctrl+C, which
sends `forget` and exits `0`. `1.0` and `1e0` count as `1`. When a reply arrives with no `subscription`, the
stream ends and the command exits `0`.

Each `deriv api ws` run opens its own connection, so a `forget` or
`forget_all` payload reaches only that connection, never a stream from another
run; they become useful with `deriv shell`.

The CLI sends a keepalive ping every 20 seconds on each open public or
account WebSocket. The CLI keeps these replies out of the output. If you
send `deriv api ws '{"ping":1}'`, the CLI prints the reply to your request.

### Payloads from a file or stdin

`deriv api ws` takes its payload, and `deriv api rest` takes its `--body`, in
one of three forms:

- inline JSON, such as `'{"time":1}'`;
- `-`, which reads the payload from stdin, such as `echo '{"time":1}' | deriv api ws -`;
- `@<file>`, which reads the payload from that file, such as `deriv api ws @proposal.json`.

Every `POST` on the confirmed list is refused today, so `--body` takes effect
once a confirmed `POST` takes a body.

A file saves you from quoting JSON in PowerShell and cmd. In PowerShell, quote
the `@` form: `deriv api ws "@payload.json"`. Files saved by PowerShell,
in UTF-8 with a byte-order mark or in UTF-16, are read correctly. The same checks apply to all
three forms. When the file can't be read, the command exits `2` with "Can't
read the payload file." (or "Can't read the --body file."), and the message
never shows the file's name or anything in it. `-` needs a pipe: in a
terminal with nothing piped in, the command exits `2` with "Pipe the payload
into the command when you use -." (or "Pipe the body into the command when
you use --body -.").

### When a payload doesn't match its schema

When required fields are missing, one message names all of them, such as
"The payload is missing the fields `contract_type`, `currency` and
`underlying_symbol`." A schema error ends with the command that shows the
call's fields, such as "Run `deriv schema proposal` to see its fields.", in
place of the usual `deriv --help` line. For `deriv api rest`, it names the
request the way `deriv schema` lists it.

A field the call doesn't take is named only when it's a field name the schema
copy knows, so a token pasted in as a field name is never shown.

When a payload names no confirmed call, the message is "The payload names no
call on the CLI's confirmed list." and it ends with "Run `deriv schema` to see
the calls." in place of the `deriv --help` line. When one of its keys is close
to a confirmed call, such as `{"tick":"R_100"}`, the message adds "Did you mean
`ticks`?". `deriv schema tick` does the same. Only names on the confirmed list
are suggested.

### Reading a schema

In a terminal, `deriv schema <call>` and `deriv schema <METHOD> <path>` show a
summary: one row per request field with its `type`, whether it's `required`,
and its allowed values or a short description. For a REST request, the rows
are its path and query parameters, then its body fields. The CLI sets the
headers and `req_id` itself, so they aren't listed. Run with `--output json` for the full
request and response schemas:

```bash
deriv schema ticks_history
deriv schema ticks_history --output json
```

### Refused calls

These calls move money, change an account or reveal a secret, so `deriv api`
refuses them and names the command to use instead:

| Call | Use instead |
| --- | --- |
| `buy` | `deriv trade buy` |
| `sell` | `deriv trade sell` |
| `cancel` | `deriv trade cancel` |
| `contract_update` | `deriv trade update` |
| `auto_start` | `deriv auto start` |
| `auto_resume` | `deriv auto resume` |
| `logout` | `deriv auth logout` |
| `POST /trading/v1/options/accounts` | `deriv accounts create` |
| `POST /trading/v1/options/accounts/{account_id}/reset-demo-balance` | `deriv accounts reset-demo` |
| `POST /trading/v1/options/accounts/{accountId}/otp` | `deriv api ws`, which opens the account session itself. The one-time session URL is a secret the CLI never prints |

`auto_pause` and `auto_stop` stay open, real accounts included, because they
only stop or pause purchases.

A refused call, a call that isn't on the confirmed list, and an invalid
payload each exit `2` and send nothing, signed in or not, on any account, and
with or without `--yes`. The message names the field and the rule, such as
`` `/amount` must be a number. ``, and never repeats a value you typed.

The schemas come from a copy in the package, so `deriv schema` and the payload
check work offline. Numbers in a payload are sent with the digits you typed.

## For AI agents that drive the CLI

An AI agent, or any program that acts for a user, can run `deriv` like a
script. Real money is at stake, so an agent that drives the CLI must:

- Use the demo account unless the user has explicitly chosen real.
- Before any real trade, show the user the account, stake and maximum loss,
  and get a clear yes for that trade.
- Place one trade per approval: no loops or batches under one approval.
- Never add `--yes` or change `allow_real_with_yes` or `real_trading` on its
  own.
- Never ask the user to paste a token into the chat.
- Not present its analysis as investment advice.

Terminal confirmation is there to prevent mistakes. A program can answer it,
such as in a pseudo-terminal, so it doesn't stop an AI agent from trading.
Leave `real_trading` off for an account and the CLI can't trade on it.
`"allow_real_with_yes": false` only turns off `--yes`, so every real trade asks
in a terminal, which a program can still answer.

## Output formats

Every command takes `--output table|json|ndjson`:

- `table` prints text for people to read. It's the default when stdout is a
  terminal.
- `json` prints JSON indented by two spaces. It's the default when stdout is
  piped or redirected.
- `ndjson` prints one compact JSON object per line.

For an empty list, table output writes `No results.` to stderr and leaves
stdout empty. JSON writes `[]` to stdout, and NDJSON writes no records. If
you have no Options accounts, `deriv accounts list` shows how to create a
demo account in table format.

Help and errors follow the same defaults. `--version` and `deriv config get path`
are the exceptions: they print the bare version or path, in a terminal or
piped, so `v=$(deriv --version)` captures just the number and
`$EDITOR "$(deriv config get path)"` opens the config file. They print
`{"version":"<version>"}` or `{"path":"<path>","file_exists":<bool>}` only with
`--output json` or `ndjson`.

Money values keep the digits the API sent in every format, so `1.50` is never
printed as `1.5`.

### Colors and borders

In a terminal, the `table` format is drawn with rounded borders (`╭─┬─╮`) and
colors. A list has a top border, the header row, one separator, a row per
record and a bottom border. A record has a separator between every two rows.
These styles apply:

- Headers and record labels are bold, and symbols (`symbol`,
  `underlying_symbol`) are cyan.
- `profit` and `profit_percentage` show `+` when above 0 and `%` after a
  percentage. A gain is green, a loss is red, and zero has no color. The
  digits stay as the API sent them.
- `CALL`, `RISE`, `UP` and `MULTUP` are green, and `PUT`, `FALL`, `DOWN` and
  `MULTDOWN` are red.
  Open and yes flags (`exchange_is_open`, `is_valid_to_sell`, `in_use`,
  `real_trading`) are green when `1` or `true` and red when `0` or `false`.
- A demo account's `account_id` starts with a yellow `[DEMO]`.
- On stderr, `Error:` is bold red and `Warning:` is bold yellow, but only when
  the output format is `table`.
- The `✓` lines that `deriv accounts use` and `deriv auth logout` write are
  green.

To turn color off, give `--no-color` to any command, or set `NO_COLOR` to any
non-empty value. To turn it on without a terminal, set `FORCE_COLOR` to any
non-empty value other than `0` or `false`; `FORCE_COLOR=0` turns it off. The
order is: `--no-color`, then `NO_COLOR`, then `FORCE_COLOR`, then whether the
stream is a terminal. The borders, the `+` and `%` marks and `[DEMO]` follow
the terminal only, so `NO_COLOR` and `--no-color` remove only the color, and
`FORCE_COLOR` on a pipe adds only the color. `--no-color` and `NO_COLOR` also
turn off the colors of the real-money confirmation questions.

Stdout and stderr are decided separately, so `deriv balance --output table | cat`
keeps a colored `Error:` on a terminal stderr. The `Error:` and `Warning:`
prefixes are colored only when the output format is `table`, so
`deriv ... | jq` (`json` when piped) and `--output json` keep stderr plain,
including the `--yes` real-money warning; with `json`, an error is plain JSON.
`json` and `ndjson` output hold
no ANSI code, and neither does piped or redirected output unless `FORCE_COLOR`
turns color on. None of them hold a border character.

In `table` output, a control or format character in a header, label or value,
such as an escape code in a field the API sent, is written as a visible
`\uXXXX` escape, so it can't move the cursor or reorder a line. Arabic and
Hebrew text stays as it is, and `json` and `ndjson` output are unchanged.

## Exit codes

Scripts can rely on these exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Unexpected error, an API error, no reply in time, a failed connection, a reply the CLI can't read, or a command that needs an account when you have no Options accounts |
| `2` | Usage error, such as an unknown command or option, or an invalid `--output` value; a command group run with no command, such as `deriv market`; or `help` with a name the CLI doesn't have, such as `deriv help nosuch`; also when the account can't be chosen, `deriv accounts reset-demo` is given a real account, or a real-account trade or run is refused by its settings, a missing terminal, or the stake limit; or when `deriv api` refuses a call, a call isn't on the confirmed list, or a call has an invalid payload; or when a strategy parameter of `deriv auto start` holds a one-time session URL |
| `3` | Not signed in, or the token was rejected (`401`), or its refresh token was refused (`400`, `401` or `403` from `/oauth2/token`) or has expired: run `deriv auth login`; also when the account list returned `401` at sign-in |
| `4` | The API returned `403`: the request was refused, or your token is missing the scopes the API names; also when the account list returned `403` at sign-in |

`deriv auth status` and the account commands exit `3` when you're signed out.

Errors go to stderr, and an error writes nothing to stdout. In `table` mode an
error is text that starts with `Error:`, except a cancelled real-money
question ("Cancelled. Nothing was traded.", "Cancelled. Nothing was started." or
"Cancelled. Nothing was resumed."), which is its message alone with no
`Error:`. In `json` and `ndjson` modes it's one JSON object on one line:

```json
{"error":{"code":"usage_error","message":"Unknown command. Usage: deriv [options] [command]","exitCode":2}}
```

A usage error never repeats the command, option, argument or value you typed,
in case it's a pasted token. It says `Unknown command.`, `Unknown option.`,
`Too many arguments.`, or `Invalid value for <option>.` with the allowed values.

If writing to stdout itself fails, the error is the text `Error: <message>` in
every mode.

The `code` field is `unexpected_error`, `usage_error`, `unauthorized`,
`forbidden`, `api_error`, or `trade_refused`.

`trade_refused` means a real-account trade or run was refused by its settings,
a missing terminal, or the stake limit (see "Real-money trading" and
"Automated trading"). Its exit code
is `2`, like a usage error, so a script can tell a refused trade from a typo in
its own command by the `code`:

```json
{"error":{"code":"trade_refused","message":"A real-account trade needs confirmation in a terminal, so nothing was traded. Run `deriv config list` to see all your settings.","exitCode":2}}
```

When the gateway replies with an error status and no API error, the message
names the status and the reply's text on one line, cut to 200 characters,
such as `The Deriv API returned HTTP 502: Bad gateway upstream timed out`. When
the reply is empty, holds your token, or mentions a session URL or OTP, the
message is only `The Deriv API returned HTTP <status>.`. An API error message
that mentions a session URL or OTP is left out too, and the message is
`The Deriv API returned an error.`. The CLI also checks for your token, a
session URL and an OTP in their percent-encoded form, such as `tok%2D1`, and
leaves a stray `%`, such as `50%`, alone.

Before the CLI writes anything to stdout or stderr, or asks a real-money
question, it checks the whole text for the token, the session URL and the OTP:
as they are, JSON-escaped (including `\uXXXX` escapes, such as `tok\u002d1`, alone or spelling a
percent-encoding) and percent-decoded. JSON escapes are decoded at most four
times, and text that still changes after that counts as holding a secret. Text
that passes is also checked with percent-encoding and JSON escapes decoded in
any order, so `tok%252D1` and `tok%5Cu002d1` are caught too, and
a secret that itself holds such characters is matched however the text encodes
it. That check follows up to eight single decoding steps but stops after 64
spellings, so it is guaranteed for every chain of up to four mixed encodings and
may miss a deeper mixed chain, which it never refuses for its depth. This covers every
command and format, stream updates, `scopes`, error codes and confirmation
cards. When the text holds one, the CLI
writes none of it and exits `1` (or `3` for a `401` and `4` for a `403`) with
"The Deriv API sent a reply that holds a secret, so the CLI won't print it.".
For a `401` or `403` the message also says "The Deriv API refused the request
(HTTP 401)." or "(HTTP 403).".
Updates a stream printed before that stay
printed. When `deriv trade buy`, `sell`, `cancel` or `update`,
`deriv accounts create`, `deriv accounts reset-demo`, `deriv auth login`, or
`deriv auto start`, `resume`, `pause` or `stop` went through and only its reply
holds a secret, the command exits `0`, prints nothing to stdout and writes a
note to stderr naming the command that shows the result (for `deriv auth login`,
`deriv auth status`, followed by the risk lines), so a script doesn't repeat it.
`deriv api ws` and `deriv api rest` keep exit `1` for a reply that holds a
secret.

`api_error` means the Deriv API returned an error. Its exit code is `1`, its
`message` is the API's message, and it has an extra `apiCode` field with the
API's error code:

```json
{"error":{"code":"api_error","message":"Symbol R_999 invalid.","exitCode":1,"apiCode":"InvalidSymbol"}}
```

In `table` mode the same error is `Error: Symbol R_999 invalid. (InvalidSymbol)`.

When the API's message is empty or blank (only whitespace, control or format
characters), `message` is the fixed text `The Deriv API returned an error.` and
a non-blank error code is still kept as `apiCode`. A WebSocket error with no
message gets the same text. A blank or missing error code leaves out
`apiCode`.

When `deriv quote`, `deriv trade buy` or `deriv auto start` gets an `api_error`
with the `apiCode` `ContractBuyValidationError`, such as an unknown contract
type, the error also carries a hint. In `table` mode the hint is the line after
the error:

```text
Error: Invalid contract type. (ContractBuyValidationError)
Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.
```

In `json` and `ndjson` modes it's the last field, `hint`:

```json
{"error":{"code":"api_error","message":"Invalid contract type.","exitCode":1,"apiCode":"ContractBuyValidationError","hint":"Run `deriv market contracts <symbol>` to see the contract types and options for a symbol."}}
```

Other API errors have no hint.

## Build environment

`npm run build` reads `DERIV_CLI_ENV`, which is `production` or `staging`, and
builds a CLI that connects to that environment only:

| `DERIV_CLI_ENV` | Trading API gateway | Auth server |
| --- | --- | --- |
| `production` | `api.derivws.com` | `auth.deriv.com` |
| `staging` | `staging-api.derivws.com` | `staging-auth.deriv.com` |

When `DERIV_CLI_ENV` is unset, the build uses `staging`, so `npm ci` builds a
CLI for development. Any other value fails the build. Nothing at run time
changes the environment.

```bash
DERIV_CLI_ENV=production npm run build
```

`npm run build` also reads `DERIV_CLI_CLIENT_ID`, the sign-in app's client ID,
and builds it in. Staging builds use the official staging app by default, so
you need no client ID to sign in on a staging build. `DERIV_CLI_CLIENT_ID`
overrides the default. Production builds have no default: the release build
gets the official production ID from the `npm` environment. Once the CLI is
published, install the published package
(`npm install -g @deriv-com/trading-cli`) to use it against production; a
production build from source has no client ID unless you set
`DERIV_CLI_CLIENT_ID`. A production build without it works for the public
commands, but `deriv auth login` exits `1` and says the CLI was built without
`DERIV_CLI_CLIENT_ID`.

```bash
DERIV_CLI_CLIENT_ID=<another app ID> npm run build
```

`npm install -g .` runs the build again, with only the variables you give
it. For a custom build, pass the same variables to the install, such as
`DERIV_CLI_CLIENT_ID=<another app ID> npm install -g .`, or run your custom
`npm run build` after the install.

## Tooling

Users need Node.js 22.24.0 or later on Node 22, 24.24.0 or later on Node 24, or
26.15.1 or later.
Development uses Node 24.24.0 (pinned in `.nvmrc`) with npm.

```bash
npm ci
npm run type-check
npm run lint
npm run format:check
npm test
```

Run `npm run format` to format the `.ts`, `.mjs` and `.js` files with Prettier;
`npm run format:check` fails when one is not formatted.

CI runs the same checks on every pull request, on Node 22.24.0, 24.24.0 and
26.15.1. CI also scans the full git history for secrets, including Deriv
tokens and account IDs, with gitleaks, and a finding fails the run with its
value redacted.

### End-to-end tests

`npm test` runs offline. Two more suites run the built `deriv` command against
the staging API, or against production when a run is started by hand for it.
They print each test's name and whether it passed or failed, never an API
reply. Below a failed test, they print the command and check that failed, such
as `deriv trade buy: exits 0`, or the sign-in step that failed, such as
`deriv auth login: the callback step passes`. A failed exit check also names the
exit code it got, such as `(got 4)`, and a failed check on an API error names
its error code, such as `(got RateLimit)`, only when the code is a plain name of
letters. A timeout prints `timed out`, and
any other error prints only `unexpected error`, so no reply or account data
reaches the log:

```bash
npm run test:e2e
npm run test:e2e:signed-in
```

- `npm run test:e2e` rebuilds `dist/` for the environment in `DERIV_CLI_ENV`
  (staging when it's unset) every time, so it always tests your latest code.
  When `DERIV_CLI_CLIENT_ID` isn't set, the rebuild keeps the client ID of the
  build already in `dist/` if that build is for the same environment.
  `E2E_SKIP_BUILD=1` keeps the build already in `dist/`, as `e2e.yml` does for
  the signed-in suite's build. `E2E_CLI`, which a post-release check sets to
  the installed `deriv`, makes both suites test that instead and build
  nothing. It runs the public commands, such as market data,
  quotes, strategies and schemas, with no sign-in. Each test uses its own
  temporary config folder. Run it signed out of staging, because a staging
  token in your OS keychain makes `[ACCT-002] Not signed in` fail.
- `npm run test:e2e:signed-in` signs in through headless Chromium with the
  test account of the environment the CLI was built for, runs the demo account
  tests, then the real-account tests, and signs out at the end. It runs only on a Linux runner, in `e2e.yml`. Anywhere else, it
  stops before it signs in.
- The real-account tests turn `real_trading` on for the test account's real
  USD Options account only, in the run's temporary config file. They first
  stop any real run and close any real contract an earlier run left open. They
  run each trade command in a terminal, so its confirmation card shows, and
  answer no to check that nothing changes. They confirm one buy and sell it at
  once, check that `--yes` follows `allow_real_with_yes`, then stop every
  running or paused real run, close every open real contract and turn both
  settings off.
- Every trade uses the smallest stake for its contract type: 0.35 USD for
  Rise/Fall, and 1 USD for Multipliers. Every buy in an automation run is
  0.35 USD too, because the tests set the strategy's `max_stake` to it. A real
  automation run has a `stop_loss` of 0.35 USD, or 0.70 USD for the run the
  tests pause and decline to resume, so Deriv stops it once its loss reaches
  that threshold. The last stake can take the loss above it.

`e2e.yml` runs the signed-in suite and then the public suite on
`github-hosted-playwright01`, the deriv-com larger runner with static IPs,
because staging allows only the runner's static IPs. It runs on every pull
request from a branch of this repo, on weekdays at 00:00 (UTC) and by hand,
one run per environment at a time. It skips pull requests from forks, and
pull requests from Dependabot, which get no Actions or environment secrets.
It first stops any automation run and closes any contracts an earlier run
left open on the demo account, and does the same after the demo tests.

Each `e2e.yml` run is one of two suites, and both sign in:

- `smoke` runs every public test and a short signed-in check: sign-in, the
  demo account, one buy and sell, no open contracts left, then on the real
  account one declined buy card and one buy at the smallest stake, sold at
  once, and logout. Pull requests run `smoke`.
- `regression` runs every public and signed-in test, every real-account test
  included. The weekday run is `regression`.

Scheduled and pull request runs always use staging. To start a run by hand,
open **E2E** on the **Actions** tab, select **Run workflow** and pick the
branch or tag to test in **Use workflow from**. Set `test_suite` to `smoke`
(the default) or `regression`, and to test production, set `environment` to
`production` and run from `master` or a `production_V*` tag. The run's name
shows both, such as `E2E | production | regression`. A production run uses the same tests
as staging, on the production test account's demo and real accounts.

The staging `regression` runs before the release tag. After the release, a
post-release check runs `smoke` on production against the package users
install from npm, not a build from source, so it also trades real money once,
at the smallest stake. Start a run by hand from `master` with
`environment` set to `production`, `test_suite` set to `smoke` and
`package_version` set to the published version, such as `1.2.3`. The run
installs the test tools with `npm ci --ignore-scripts`, so the checkout is
never built, installs that version of `@deriv-com/trading-cli`, checks that
the installed package and `deriv --version`, run through Node and on its own,
are that version, and runs `smoke`
against the installed `deriv`. It signs in with the client ID built into the
published package. With any other `environment` or
`test_suite`, or a value that isn't a version number, the run fails before it
installs anything. Leave `package_version` empty to build from source. A
production run from source can still be started by hand.

Runs on one environment queue one after another. GitHub keeps only the newest
waiting run, so a waiting run (a pull request check or the nightly regression)
is cancelled when another run queues behind it; rerun it from the Actions page.

Before the tests start, a separate job in `e2e.yml` checks that no file in the
repo holds the value of `E2E_USER_AGENT`, and fails when the secret is empty.
It runs with the secret on scheduled runs, runs started by hand and pull
requests from a branch of this repo. It isn't in the queue, so a run cancelled
while it waits still gets this check's result. `npm test` skips the check when
`E2E_USER_AGENT` is unset.

A repo admin sets these up once:

- The GitHub environment `e2e-staging`, with no branch or tag rule, so pull
  requests and runs by hand on any branch or tag can use it, and
  `e2e-production`, which allows only the `master` branch and `production_V*`
  tags, so a production run is started by hand on `master` or a release tag.
  The test account secrets and the client ID variable (production only)
  below go in these environments, not in the repo.
- In `e2e-staging`: the secrets `E2E_STAGING_EMAIL` and `E2E_STAGING_PASSWORD`
  (the staging test account) and `E2E_USER_AGENT`, and no variable. The staging
  runs sign in with the official staging app built into staging builds, so
  `e2e-staging` holds only these secrets.
- In `e2e-production`: the secrets `E2E_PRODUCTION_EMAIL` and
  `E2E_PRODUCTION_PASSWORD` (the production test account) and
  `E2E_USER_AGENT`, and the variable `E2E_PRODUCTION_CLIENT_ID`, which is set to
  the official production app's ID once it is live, used by runs that build from
  source.
- The official production app has the redirect
  `http://127.0.0.1/deriv-trading-cli/callback` (any port) and the scopes
  `trade`, `account_manage` and `offline_access`.
- Each test account signs in with only an email and password, and has exactly
  one demo Options account and a funded real USD Options account. Without a
  real USD Options account, a run fails at
  `[E2E-025] The real Options account`, which names the missing account.
- `E2E_USER_AGENT` holds the browser user agent the environment's bot
  protection lets through. The signed-in suite sends it on staging and
  production and never prints it. If it's not set, the signed-in suite stops
  before it signs in and names `E2E_USER_AGENT`. If it's blocked,
  `[AUTH-002] Successful browser sign-in` fails at the first browser step and
  names the blocking page.

### Schemas

`schemas/deriv-api-v2/` holds the API schemas from a `deriv-api-v2` production
release, and `release.json` names the release and its SHA-256.
`schemas/confirmed.json` is the confirmed endpoint list, kept by hand. To
update the copy to the latest production release, run:

```bash
npm run sync-schemas
```

It reads the public `deriv-com/deriv-api-schemas` mirror, which republishes
every `deriv-api-v2` production release with the same tag and the same
`schemas.zip`. It needs a `gh` login (any account, with no access to
`deriv-api-v2`) and needs `unzip` on your `PATH` (Windows doesn't include it).
`npm run sync-schemas -- --zip <file> --tag <tag>` installs a `schemas.zip`
you already have. The sync stops, and changes nothing, when a call on the
confirmed list has lost its schema.

To find out whether the pinned copy is behind the latest release, run:

```bash
npm run check-schemas
```

The copy is behind only when a newer release changes, adds or removes a schema
file. A newer release with the same files passes the check, so the daily
workflow opens no issue for it.

The daily `Schemas drift check` workflow runs the same check. While the copy is
behind, it opens one issue and keeps it updated. The issue's title names the
latest release, such as "API schemas are behind production_v20261119_0". A
republished release is titled "API schemas republished on <date>: <tag>", and
when the check names no latest release (for example, the mirror can't be read),
the issue is titled "The schemas drift check failed on <date>". A later run
keeps the title unless it names a release and gives a different title. A
republished release keeps the date in its title. The issue carries the
`schemas-drift` label, which the workflow uses to find it. Once a pull request
that updates the schemas has merged, its next run closes the issue. A run also
closes it when the latest release changes no schema file in the pinned copy.

## Releasing

This section is for maintainers. Nothing is published to npm until the
preflight below passes.

The release bot cuts a `production_V<YYYYMMDD>_<n>` tag and a GitHub Release,
which starts `.github/workflows/publish.yml`. A reviewer approves each run in
the `npm` environment before the job runs, and the job then publishes to npm.
A GitHub pre-release doesn't publish. Promoting it to a full release doesn't
publish it either. Publish a new release instead. Before the first release, the
`npm` environment gets a deployment rule that allows only `production_V*`
tags, a tag ruleset protects those tags, a ruleset for `master` requires a
reviewed pull request and the CI checks (`verify` on every Node version, and
`secrets-scan`), and npm trusted publishing is bound to `publish.yml` and the
`npm` environment, with **Allow `npm publish`** turned on. Turn this setting
on for the existing trusted publisher too. Keep **Prevent self-review** off on the `npm` environment so a
required reviewer can start and approve the same run. The reviewer approves
before the preflight runs, and the approval screen doesn't show the version,
so the reviewer first checks the release tag and the `version` in `package.json`
at that tag.
Turn off **Allow administrators to bypass configured protection rules** on
the `npm` environment so an administrator can't skip that approval.

Bump `version` in a reviewed pull request before each release, with
`npm version <version> --no-git-tag-version`, which updates `package.json` and
`npm-shrinkwrap.json` together. The same pull request moves the
`## [Unreleased]` entries in `CHANGELOG.md` under a `## [<version>] - <date>`
heading and updates the `[Unreleased]` compare link and the new version's link
to the release tag. The first release is `0.1.0`. The tag names the release but
doesn't set the version.

Take the tag from the release milestone's name: the release bot names the tag
after the milestone and never renames the milestone, so the links and the date
in `## [<version>] - <date>` follow the milestone. If the release is published
under a different tag, for example a new release after a pre-release or a failed
publish, a follow-up pull request points the links and the date at that tag.

The job first runs `scripts/publish-preflight.mjs`, which refuses to publish,
with one message per item, while any of these is true:

- `package.json` is `"private": true`, or has no `license` or `repository`.
- `package.json` has no `version` string.
- `package.json` has the placeholder version `0.0.0`.
- `package.json` has a prerelease version, such as `0.1.0-rc.1`, or any other
  version that isn't a plain `<major>.<minor>.<patch>`, such as `0.1.0+build.1`.
- The repository isn't public.
- There's no production client ID: no build default and no
  `DERIV_CLI_CLIENT_ID` variable on the `npm` environment.
- The version is already on npm, or isn't newer than npm's `latest`, so a
  release never moves `latest` back to an older version.
- The tag isn't a `production_V<YYYYMMDD>_<n>` tag.
- The release commit isn't on `origin/master`, or the checkout is shallow so
  that can't be checked. The job checks out the full history for this check.
- The release commit's `CI` push run (`ci.yml`) hasn't completed with
  `success`, or the GitHub API request for it fails. It counts only that run,
  the newest one: other workflows and scheduled runs on the commit don't
  matter. The checked-out commit must also be the commit that started the
  workflow. `publish.yml` grants the job `actions: read` and passes
  `GITHUB_TOKEN`, the commit SHA, and the repository for this check.

It then installs with `npm ci --ignore-scripts`, builds with
`DERIV_CLI_ENV=production` and the `npm` environment's
`DERIV_CLI_CLIENT_ID`, checks the build for staging hosts with
`scripts/check-dist.mjs`, publishes with `npm publish --provenance`, and
writes the package name, version, and tag to the job summary. The job gets its
npm rights from trusted publishing (OIDC) only, with no token. OIDC needs npm
11.5.1 or later, which the `.nvmrc` Node (24.24.0, with npm 11.21.3) has. A version
that is still staged on npm (from `npm stage publish`) blocks `npm publish` of
the same version, and the preflight's `npm view` doesn't see it. Run
`npm stage list @deriv-com/trading-cli` with the `.nvmrc` Node, reject the
stage for that version (`npm stage reject <stage-id>`). If the failed run used
`npm publish`, re-run `publish.yml` for the same tag. If it used
`npm stage publish`, create a new production tag and GitHub Release from a
commit on `master` with the direct-publish workflow. A rerun uses the original
workflow and would stage the version again. Don't approve a stage to recover:
the retry then finds the version on npm and stops, the stage may not come from
CI, and an older stage would move `latest` back. Releases no longer use stages, so
reject every stage that `npm stage list @deriv-com/trading-cli` shows, and never
approve one. The package holds only `dist/`, `schemas/`, `npm-shrinkwrap.json`,
`package.json`, `README.md`, and `LICENSE`. `npm-shrinkwrap.json` pins dependency
versions only for installs with npm; other package managers ignore it.

A local `npm publish` runs the preflight through `prepublishOnly`, which
refuses unless the release variables are set, and the build refuses anything but
a production build during `npm publish`. On npm 11 (Node 24, the `.nvmrc`
version), `--ignore-scripts` skips the hook and the guard. npm 10 (Node 22)
still runs `prepare`, which rebuilds `dist`, and during `npm publish` the build
guard still applies. Publishing a packed tarball (`npm publish <tarball>`) runs
no scripts. Set the package on npm to require 2FA and disallow tokens. Trusted
publishing still works with that setting, and a maintainer's own publish needs
2FA. `npm publish --dry-run`
runs the preflight too, so on npm 11 build first with
`DERIV_CLI_ENV=production npm run build`, then run
`npm pack --dry-run --ignore-scripts` to preview the package.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md): how to report an issue, set up the
  project and open a pull request.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): what we expect from everyone who
  takes part.
- [SECURITY.md](SECURITY.md): how to report a vulnerability and use the CLI
  safely.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.

# Changelog

All notable changes to this project are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.1] - 2026-12-29

### Changed

- Sign-in now uses the redirect
  `http://127.0.0.1:<port>/deriv-trading-cli/callback`. Update to this
  version, because Deriv's sign-in server will later stop accepting the
  redirect that earlier versions use, and those versions will then not be able
  to sign in.
- On Node.js 26, the CLI now needs 26.15.1 or later, a security release.

## [0.3.0] - 2026-12-17

### Added

- In a terminal, `table` output is now drawn with rounded borders and colors:
  bold headers and labels, cyan symbols, green and red profit with `+`, `-`
  and `%`, green and red direction and open or yes flags, a yellow `[DEMO]`
  label, bold red `Error:`, bold yellow `Warning:` and green `✓` lines.
- A global `--no-color` option, and support for `NO_COLOR` and `FORCE_COLOR`.
  `json` and `ndjson` output are unchanged. Piped or redirected `table`
  output gains color only when `FORCE_COLOR` turns it on, never borders.

### Security

- `table` output writes a control or format character in a header, label or
  value as a visible `\uXXXX` escape, so text from the API can't move the
  cursor.

## [0.2.0] - 2026-12-14

### Changed

- `deriv quote` and `deriv trade buy` now accept only `--basis stake`, because
  the Deriv API no longer accepts `payout`; `--basis payout` is refused before
  anything is sent.
- The CLI now needs Node.js 22.24.0, 24.24.0 or 26.15.0 or later, the December
  2026 security releases. npm warns when you install it on an older Node.js.

### Fixed

- `deriv accounts create` now also writes "You already have a demo account, so
  no new account was created." (or `real`) to stderr when the account already
  exists. It still prints the account record.

## [0.1.0] - 2026-12-08

### Added

- Market data commands (`deriv market`) and `deriv quote`, which read Deriv's
  public Options WebSocket with no sign-in.
- Browser sign-in with OAuth2 Authorization Code and PKCE (`deriv auth`). The
  CLI keeps the access token and refresh token in the OS keychain, refreshes
  the access token before it expires, and revokes both tokens at logout. A
  revoked token may keep working until it expires.
- Account commands (`deriv accounts`, `deriv portfolio`, `deriv statement` and
  `deriv profit-table`) to list, create and choose Options accounts and reset
  a demo account's balance (`deriv accounts reset-demo`), and to read positions
  and history. `deriv balance` shows balances, and
  `--follow` keeps it updating. Commands use the demo account unless you
  choose another.
- Trading commands (`deriv trade`) with real-money safeguards: real-money
  trading is off by default, a real-account trade asks for confirmation in a
  terminal, and a `buy` on a real account has a stake limit (`max_stake`).
- Automated trading (`deriv auto`), which follows the same real-account rules
  as `deriv trade`.
- Guarded generic API calls (`deriv api` and `deriv schema`), which send only
  the calls on the confirmed endpoint list and refuse the calls that move
  money, change an account or reveal a secret.
- Settings commands (`deriv config`) to read the configuration with
  `config list` and `config get`.
- Output as a table, JSON or one JSON object per line (`--output`), and stable
  exit codes.

[Unreleased]: https://github.com/deriv-com/deriv-trading-cli/compare/production_V20261229_0...HEAD
[0.3.1]: https://github.com/deriv-com/deriv-trading-cli/releases/tag/production_V20261229_0
[0.3.0]: https://github.com/deriv-com/deriv-trading-cli/releases/tag/production_V20261217_0
[0.2.0]: https://github.com/deriv-com/deriv-trading-cli/releases/tag/production_V20261211_0
[0.1.0]: https://github.com/deriv-com/deriv-trading-cli/releases/tag/production_V20261208_0

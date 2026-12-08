# Changelog

All notable changes to this project are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- `deriv market times --date` refuses a date that doesn't exist, such as
  `2026-02-30`, with exit `2` and sends nothing.
- An API error with an empty or blank message now reads "The Deriv API returned
  an error.", and a blank error code is left out.

## [0.1.0] - 2026-12-07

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

[Unreleased]: https://github.com/deriv-com/deriv-trading-cli/compare/production_V20261207_0...HEAD
[0.1.0]: https://github.com/deriv-com/deriv-trading-cli/releases/tag/production_V20261207_0

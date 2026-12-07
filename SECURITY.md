# Security policy

## Supported versions

Security fixes go into the latest npm release of `@deriv-com/trading-cli`.
Update to the latest release to get them.

## Reporting a vulnerability

Report a vulnerability in private. Do not open a public issue, a pull request
or a discussion for it.

- Open a private security advisory on this repository. This is the preferred
  way: use the **Report a vulnerability** button on the Security tab.
- Or email `security@deriv.com`.

Include what the problem is, how to reproduce it, and its impact. Don't include
a real token, a refresh token, a one-time WebSocket URL or an account ID in the
report. We aim to acknowledge reports within a few business days.

## Using the CLI safely

- Real-money trading stays off until you set `real_trading`. `real_trading`
  lists the real accounts the CLI may trade on, or `true` allows every real
  account. Leave `real_trading` off for an account and the CLI can't trade on
  it. These settings protect you against mistakes, such as a script that runs
  on the wrong account. They don't protect you against a program that can
  already use your computer, because such a program can edit `config.json`
  too.
- `"allow_real_with_yes": false` turns off `--yes`, so a script with no
  terminal can't trade on a real account. Every real trade then asks in a
  terminal, and a program running in a pseudo-terminal can still answer that
  question, so it doesn't stop an AI agent.
- Keep `max_stake` set. It limits the price of a real-account `buy` and the
  stake of each buy in an automated run. It is 500.00 by default, and
  `"max_stake": false` removes it.
- Your token and refresh token stay in the OS keychain and are never printed.
  If no keyring service can be reached outside macOS and Windows, the CLI
  keeps them in a file only you can read and warns you with the file's name.
  A keychain that refuses access, or a keychain module that can't load, stops
  sign-in instead.
- `deriv auth login` and `deriv auth logout` reset the config file to `{}`, so
  `real_trading`, `allow_real_with_yes` and `max_stake` go back to their
  defaults and need setting again after each sign-in.
- `deriv auth logout` revokes your token and refresh token, then deletes them.
  A revoked token may keep working until it expires, so log out on a shared
  machine and treat a lost token as exposed until then.
- Install only `@deriv-com/trading-cli` from npm, and check the package name
  before you install.

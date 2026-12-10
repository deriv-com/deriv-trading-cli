# Contributing

Thank you for helping with the Deriv Trading CLI. This guide covers how to
report an issue, set up the project and open a pull request.

## Reporting issues

- **Bugs.** Open an issue with the command you ran, the behaviour you expected
  and the actual behaviour. Include no tokens or account IDs, and no one-time
  WebSocket URLs. Use made-up values instead.
- **Features.** Open an issue before you start work on a feature, so a
  maintainer can agree the scope with you.
- **Pull requests.** Every pull request closes an issue. Open one first if
  none exists.
- **Security.** Don't open a public issue. Follow [SECURITY.md](SECURITY.md).

## Setting up

Use Node.js 22.24.0 or later on Node 22, 24.24.0 or later on Node 24, or
26.15.0 or later. These are the versions in `engines` in `package.json`.
`.nvmrc` pins the development version.

- `npm ci` installs the dependencies.
- `npm test` runs the tests.
- `npm run type-check` checks the types.
- `npm run lint` runs ESLint.
- `npm run format:check` checks the formatting.

Run `npm run format` to fix formatting. Don't format `.ts`, `.mjs` or `.js`
files by hand. All the checks must pass before you open a pull request.

`npm run build` builds the CLI for staging, which is the default for
development. A production build needs `DERIV_CLI_ENV=production`. Without
`DERIV_CLI_CLIENT_ID` it builds and the public commands work, but
`deriv auth login` fails with a message saying so. See the Build environment
section of the [README](README.md#build-environment).

## Dependencies

Keep dependencies to a minimum. When you change one, refresh
`npm-shrinkwrap.json`, never add a `package-lock.json`, and make sure
`npm audit` reports nothing.

## Safeguards and test data

- Don't weaken a real-money safeguard or the output secret guard without the
  agreement of a maintainer. Explain any change to them in your pull request.
- Use made-up test data only. For an account ID, use the placeholder
  `ROT90000002`. Never commit real tokens, real account IDs or real API
  replies.

## Pull requests

- Make one change per pull request, with tests for it.
- Fill in the pull request template.
- Make sure all checks pass. A maintainer reviews every pull request.

## Licence and conduct

By contributing, you agree that your contribution is licensed under the MIT
licence in [LICENSE](LICENSE). Everyone taking part follows the
[Code of conduct](CODE_OF_CONDUCT.md).

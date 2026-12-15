import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AuthContext } from "../src/context.js";
import {
  closeAccountServers,
  fixtureReplies,
  MONEY_MOVING,
  OTP,
  startAccountServers,
  writeConfig,
  type AccountServerOptions,
} from "./support/accounts.js";
import { TEST_NOW, cli, freePort, startCli, testAuth, type CliOptions } from "./support/cli.js";
import type { LiveCard, Prompts } from "../src/prompts.js";
import { checkWriter, hasOutputSecret, registerSecrets, SecretOutputError, withSecretGuard } from "../src/secrets.js";
import { json, startHttpStub, type HttpStub } from "./support/http-stub.js";
import { memoryKeychain, unavailableKeychain, type MemoryKeychain } from "./support/keychain.js";
import { HOLDS_SECRET } from "./support/leaks.js";
import { startStalledServer, startStub, withReqId } from "./support/ws-stub.js";

const NO_WS = "ws://127.0.0.1:1";
const ACCESS_TOKEN = "tok-SECRET-1";
const REFRESH_TOKEN = "rt-SECRET-2";
const ROTATED_ACCESS = "tok-SECRET-3";
const ROTATED_REFRESH = "rt-SECRET-4";
/** Every token a refreshing sign-in holds, old and rotated. */
const ALL_TOKENS = [ACCESS_TOKEN, REFRESH_TOKEN, ROTATED_ACCESS, ROTATED_REFRESH];
/** A token made only of letters, digits and underscores, so it looks like a field name. */
const WORD_TOKEN = "pat_WordSECRET4";
const FORMATS = ["table", "json", "ndjson"] as const;
const GATEWAY_STATUSES = [200, 401, 403, 500];

const stubs: HttpStub[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
  await closeAccountServers();
});

type TokenReply = { status: number; body: unknown };

const TOKEN_REPLIES: TokenReply[] = [
  { status: 200, body: { access_token: ACCESS_TOKEN, expires_in: 3600, scope: "trade" } },
  { status: 200, body: { access_token: ACCESS_TOKEN, expires_in: 3600, refresh_token: REFRESH_TOKEN, scope: "trade account_manage offline_access" } },
  { status: 400, body: { error: "invalid_grant", error_description: `bad ${ACCESS_TOKEN} ${REFRESH_TOKEN}` } },
  { status: 200, body: `access_token=${ACCESS_TOKEN}&refresh_token=${REFRESH_TOKEN}` },
];

/** What `/oauth2/token` can answer to a refresh, each echoing the refresh token it was sent. */
const REFRESH_REPLIES: TokenReply[] = [
  { status: 200, body: { access_token: ROTATED_ACCESS, expires_in: 3600, refresh_token: ROTATED_REFRESH, token_type: "Bearer" } },
  { status: 200, body: { access_token: ROTATED_ACCESS, refresh_token: "" } },
  { status: 400, body: { error: "invalid_grant", error_description: `${REFRESH_TOKEN} was already used` } },
  { status: 403, body: { error: "access_denied", error_description: `${REFRESH_TOKEN} ${ACCESS_TOKEN}` } },
  { status: 503, body: `${REFRESH_TOKEN} ${ACCESS_TOKEN}` },
  { status: 200, body: `access_token=${ROTATED_ACCESS}&refresh_token=${ROTATED_REFRESH}` },
];

const refreshable = () => ({
  accessToken: ACCESS_TOKEN,
  expiresAt: new Date(TEST_NOW - 1000).toISOString(),
  refreshToken: REFRESH_TOKEN,
  refreshExpiresAt: new Date(TEST_NOW + 86_400_000).toISOString(),
  scopes: ["trade", "account_manage", "offline_access"],
  environment: "staging",
});

/** Sign-in settings for a stored, expired access token with a refresh token, and an auth server that answers each refresh with `reply`. */
async function refreshingAuth(reply: TokenReply = REFRESH_REPLIES[0] as TokenReply): Promise<Partial<AuthContext>> {
  const authServer = await startHttpStub((request, response) =>
    request.path === "/oauth2/token" ? json(response, reply.status, reply.body) : json(response, 200, {}),
  );
  stubs.push(authServer);
  return { keychain: memoryKeychain({ staging: JSON.stringify(refreshable()) }), authBaseUrl: authServer.url, issuer: authServer.url };
}

let revocations = 0;

/** The auth server replies to `/oauth2/revoke` with `gatewayStatus` too, echoing the token it was sent. */
async function servers(gatewayStatus: number, tokenReply: TokenReply) {
  const gateway = await startHttpStub((request, response) => {
    const sent = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    json(response, gatewayStatus, { echo: sent }, gatewayStatus === 403 ? { "WWW-Authenticate": `Bearer scope="${sent}"` } : {});
  });
  const authServer = await startHttpStub((request, response) => {
    if (request.path === "/oauth2/auth") {
      const location = new URL(request.query.get("redirect_uri") ?? "");
      location.search = new URLSearchParams({ code: "code-1", state: request.query.get("state") ?? "" }).toString();
      response.writeHead(302, { Location: location.toString() }).end();
    } else if (request.path === "/oauth2/revoke") {
      revocations++;
      json(response, gatewayStatus, { error: "invalid_token", error_description: new URLSearchParams(request.body).get("token") });
    } else {
      json(response, tokenReply.status, tokenReply.body);
    }
  });
  stubs.push(gateway, authServer);
  return { apiBaseUrl: gateway.url, authBaseUrl: authServer.url, issuer: authServer.url };
}

function browser() {
  const pages: string[] = [];
  let visit: Promise<void> = Promise.resolve();
  const openBrowser = async (url: string) => {
    visit = (async () => {
      const redirect = await fetch(url, { redirect: "manual" });
      const callback = new URL(redirect.headers.get("location") ?? "");
      callback.hostname = "127.0.0.1";
      pages.push(await (await fetch(callback)).text());
    })();
  };
  return { pages, openBrowser, visited: () => visit };
}

test("[CRED-004] no auth command shows a token in any format or outcome", { timeout: 60_000 }, async () => {
  const seen: string[] = [];
  const record = (result: { stdout: string; stderr: string }) => seen.push(result.stdout, result.stderr);

  for (const format of FORMATS) {
    for (const gatewayStatus of GATEWAY_STATUSES) {
      for (const tokenReply of TOKEN_REPLIES) {
        for (const keychain of [memoryKeychain(), unavailableKeychain()]) {
          const fake = browser();
          const auth: Partial<AuthContext> = {
            ...(await servers(gatewayStatus, tokenReply)),
            keychain,
            configDir: testAuth().configDir,
            openBrowser: fake.openBrowser,
          };
          record(await cli(["auth", "login", "--output", format], NO_WS, { auth }));
          await fake.visited();
          seen.push(...fake.pages);
          record(await cli(["auth", "status", "--output", format], NO_WS, { auth }));
          record(await cli(["auth", "logout", "--output", format], NO_WS, { auth }));
        }
      }
    }
  }

  for (const format of FORMATS) {
    for (const reply of REFRESH_REPLIES) {
      const gateway = await startHttpStub((request, response) => {
        const sent = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
        json(response, 200, { echo: sent });
      });
      stubs.push(gateway);
      const auth: Partial<AuthContext> = { ...(await refreshingAuth(reply)), apiBaseUrl: gateway.url, configDir: testAuth().configDir };
      record(await cli(["auth", "status", "--output", format], NO_WS, { auth }));
      record(await cli(["auth", "logout", "--output", format], NO_WS, { auth }));
    }
  }

  expect(seen.length).toBeGreaterThan(0);
  expect(revocations).toBeGreaterThan(0);
  for (const text of seen) for (const secret of ALL_TOKENS) expect(text).not.toContain(secret);
});

const ACCOUNT_COMMANDS = [
  ["accounts", "list"],
  ["accounts", "create", "--type", "demo"],
  ["accounts", "use", "DOT90000001"],
  ["accounts", "reset-demo"],
  ["balance"],
  ["balance", "--follow"],
  ["portfolio"],
  ["statement"],
  ["profit-table"],
  ["trade", "buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t"],
  ["trade", "buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t", "--dry-run"],
  ["trade", "sell", "250331908408"],
  ["trade", "cancel", "250331908408"],
  ["trade", "update", "250331908408", "--take-profit", "5"],
  ["trade", "update", "250331908408", "--history"],
  ["trade", "watch", "250331908408"],
];

const STREAMS = ["--follow", "watch"];
/** An OTP that URL encoding changes, so the decoded and encoded forms differ. */
const ENCODED_OTP_VALUE = "otp+SECRET/5";
const ENCODED_OTP = encodeURIComponent(ENCODED_OTP_VALUE);

/** Replies to every gateway request with `status` and a body, and for a 403 a header, that echo the token it was sent. */
function echoingGateway(status: number): AccountServerOptions["route"] & object {
  return (request, response) => {
    const sent = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const body = status === 400 ? { errors: [{ code: "Bad", message: `bad ${sent}` }] } : { echo: sent };
    json(response, status, body, status === 403 ? { "WWW-Authenticate": `Bearer scope="${sent}"` } : {});
    return true;
  };
}

/** Runs a command; a stream is interrupted after its first update, or after a short wait when none comes. */
async function runAccountCommand(argv: string[], wsUrl: string, options: CliOptions) {
  const started = startCli(argv, wsUrl, options);
  if (STREAMS.some((word) => argv.includes(word))) {
    let finished = false;
    void started.done.then(() => (finished = true));
    await vi.waitFor(() => expect(finished || started.stdout() !== "").toBe(true), { timeout: 500 }).catch(() => {});
    if (!finished) started.interrupt();
  }
  await started.done;
  return { stdout: started.stdout(), stderr: started.stderr() };
}

/** Answers each money-moving request with a record the CLI can't read, and every other request with its fixture. */
const unreadableTradeReply: AccountServerOptions["ws"] & object = (request, socket, text) => {
  const name = MONEY_MOVING.find((key) => key in request);
  if (name === undefined) return fixtureReplies(request, socket, text);
  socket.send(withReqId(`{"${name}":"x"}`, request));
};

/** Answers `proposal_open_contract` with an empty contract, and every other request with its fixture. */
const noContract: AccountServerOptions["ws"] & object = (request, socket, text) => {
  if (!("proposal_open_contract" in request)) return fixtureReplies(request, socket, text);
  socket.send(withReqId('{"msg_type":"proposal_open_contract","proposal_open_contract":{}}', request));
};

/** Every account command in every format, with a stored token, through each gateway and session outcome. */
async function accountCommandOutputs(): Promise<string[]> {
  const seen: string[] = [];
  const refusedPort = await freePort();
  const stalled = await startStalledServer();
  const outcomes: [string, AccountServerOptions, CliOptions][] = [
    ["success", {}, {}],
    ...[401, 403, 500, 400].map((status): [string, AccountServerOptions, CliOptions] => [`gateway ${status}`, { route: echoingGateway(status) }, {}]),
    ["refused session URL", { otpUrl: (_id, type) => `wss://elsewhere.example/trading/v1/options/ws/${type}?otp=${OTP}` }, {}],
    [
      "refused connection",
      { otpUrl: (_id, type) => `ws://127.0.0.1:${refusedPort}/trading/v1/options/ws/${type}?otp=${OTP}` },
      { accountWsOrigin: `ws://127.0.0.1:${refusedPort}` },
    ],
    [
      "session API error",
      {
        ws: (request, socket) =>
          socket.send(JSON.stringify({ error: { code: "InvalidToken", message: `bad ${OTP} ${ALL_TOKENS.join(" ")}` }, req_id: request.req_id })),
      },
      {},
    ],
    ["unreadable reply", { ws: (_request, socket) => socket.send("not json") }, {}],
    ["no reply", { ws: () => {}, timeoutMs: 100 }, {}],
    [
      "connection not opened in time",
      { otpUrl: (_id, type) => `${stalled.origin}/trading/v1/options/ws/${type}?otp=${OTP}`, timeoutMs: 100 },
      { accountWsOrigin: stalled.origin },
    ],
    ["unreadable reply after the trade", { ws: unreadableTradeReply }, {}],
    ["no such contract", { ws: noContract }, {}],
    ...secretEchoes().map(([name, serverOptions]): [string, AccountServerOptions, CliOptions] => [name, serverOptions, {}]),
  ];
  for (const [, serverOptions, extra] of outcomes) {
    const refreshing = await refreshingAuth();
    const servers = await startAccountServers({ ...serverOptions, auth: { ...refreshing, ...serverOptions.auth } });
    for (const format of FORMATS) {
      for (const argv of ACCOUNT_COMMANDS) {
        (refreshing.keychain as MemoryKeychain).entries.set("staging", JSON.stringify(refreshable()));
        const options = { ...servers.options, ...extra, auth: { ...servers.options.auth } };
        const result = await runAccountCommand([...argv, "--output", format], servers.ws.url, options);
        seen.push(result.stdout, result.stderr);
      }
    }
    await closeAccountServers();
  }
  await stalled.close();
  return seen;
}

/** Session API errors whose message echoes one form of a secret: the OTP decoded or encoded, the URL as sent or as built, or the token. */
function secretEchoes(): [string, AccountServerOptions][] {
  let lastUrl = { sent: "", built: "" };
  const echo =
    (form: (sessionUrl: { sent: string; built: string }) => string): AccountServerOptions["ws"] & object =>
    (request, socket) =>
      socket.send(JSON.stringify({ error: { code: "InvalidToken", message: `bad ${form(lastUrl)}` }, req_id: request.req_id }));
  const otpUrl = (_id: string, type: string, origin: string) => {
    const sent = `${origin.replace(/^ws:/, "WS:")}/trading/v1/options/ws/${type}?otp=${ENCODED_OTP}`;
    lastUrl = { sent, built: new URL(sent).href };
    return sent;
  };
  return [
    ["echoes the decoded OTP", { otpUrl, ws: echo(() => ENCODED_OTP_VALUE) }],
    ["echoes the encoded OTP", { otpUrl, ws: echo(() => ENCODED_OTP) }],
    ["echoes the URL as sent", { otpUrl, ws: echo((url) => url.sent) }],
    ["echoes the URL as built", { otpUrl, ws: echo((url) => url.built) }],
    ["echoes the token in use", { otpUrl, ws: echo(() => ACCESS_TOKEN) }],
    ...ALL_TOKENS.map((token): [string, AccountServerOptions] => [`echoes the token ${token}`, { otpUrl, ws: echo(() => token) }]),
  ];
}

let accountOutputs: Promise<string[]> | undefined;
const outputsOnce = () => (accountOutputs ??= accountCommandOutputs());

test("[ASES-003] no account command shows the one-time URL in any format or outcome", { timeout: 120_000 }, async () => {
  const seen = await outputsOnce();
  const all = seen.join("\n");
  expect(all).toContain("won't connect to");
  expect(all).toContain("Could not connect to the Deriv API at 127.0.0.1");
  expect(all).toContain("InvalidToken");
  expect(all).toContain("No reply from the Deriv API");
  expect(all).toContain("The trade may have gone through");
  expect(all).toContain("Could not connect to the Deriv API at 127.0.0.1");
  expect(all).toMatch(/Could not connect to the Deriv API at 127\.0\.0\.1:\d+ within 0\.1 seconds\./);
  expect(all).toContain("The trade went through, but the CLI can't read");
  expect(all).toContain("The Deriv API has no contract 250331908408 on account DOT90000001.");
  for (const text of seen) {
    for (const secret of [OTP, ENCODED_OTP_VALUE, ENCODED_OTP, "otp=", "SECRET/5"]) expect(text).not.toContain(secret);
  }
});

const MONEY_COMMANDS = [
  ["trade", "buy", "R_100", "--type", "CALL", "--amount", "10", "--duration", "5t"],
  ["trade", "sell", "250331908408"],
  ["trade", "cancel", "250331908408"],
  ["trade", "update", "250331908408", "--take-profit", "5"],
];

test("[TRD-010] no trade refusal or question shows the token or the one-time URL", { timeout: 60_000 }, async () => {
  const seen: string[] = [];
  const asked: string[] = [];
  const echoError: AccountServerOptions["ws"] & object = (request, socket, text) => {
    if ("proposal_open_contract" in request || "proposal" in request) return fixtureReplies(request, socket, text);
    socket.send(JSON.stringify({ error: { code: "InvalidToken", message: `bad ${ENCODED_OTP_VALUE} ${ACCESS_TOKEN}` }, req_id: request.req_id }));
  };
  for (const ws of [undefined, echoError, noContract]) {
    const started = await startAccountServers({
      ...(ws && { ws }),
      otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=${ENCODED_OTP}`,
    });
    for (const format of FORMATS) {
      for (const argv of MONEY_COMMANDS) {
        writeConfig(started, {});
        const refused = await cli([...argv, "--account", "ROT90000002", "--output", format], started.ws.url, started.options);
        seen.push(refused.stdout, refused.stderr);
        writeConfig(started, { real_trading: true });
        const questioned = await cli([...argv, "--account", "ROT90000002", "--output", format], started.ws.url, {
          ...started.options,
          auth: {
            ...started.options.auth,
            terminal: { stdin: true, stderr: true },
            prompts: { ...testAuth().prompts, confirmTrade: async (message: string) => (asked.push(message), "y") },
          },
        });
        seen.push(questioned.stdout, questioned.stderr);
      }
    }
    await closeAccountServers();
  }
  const all = seen.join("\n");
  expect(all).toContain("Real-money trading is turned off");
  expect(all).toContain("The Deriv API returned an error.");
  expect(all).toContain("The Deriv API has no contract 250331908408 on account ROT90000002, so nothing was sent.");
  expect(asked.length).toBeGreaterThan(0);
  for (const text of [...seen, ...asked]) {
    for (const secret of [OTP, ENCODED_OTP_VALUE, ENCODED_OTP, "otp=", ...ALL_TOKENS]) expect(text).not.toContain(secret);
  }
});

test("[CRED-004] no account command shows the token in any format or outcome", { timeout: 120_000 }, async () => {
  const seen = await outputsOnce();
  const all = seen.join("\n");
  expect(all).toContain("Bad");
  for (const text of seen) for (const secret of ALL_TOKENS) expect(text).not.toContain(secret);
});

test("[GAPI-011] no deriv api outcome shows the token or the one-time URL in any format", { timeout: 120_000 }, async () => {
  const seen: string[] = [];
  const echoes = (request: Record<string, unknown>) =>
    "ping" in request
      ? `{"msg_type":"ping","ping":"${ACCESS_TOKEN}"}`
      : "portfolio" in request
        ? `{"error":{"code":"Bad","message":"otp ${OTP} or ${ACCESS_TOKEN}"},"msg_type":"portfolio"}`
        : undefined;
  const session = (request: Record<string, unknown>, socket: Parameters<typeof fixtureReplies>[1], text: string) => {
    const echo = echoes(request);
    if (echo !== undefined) socket.send(withReqId(echo, request));
    else fixtureReplies(request, socket, text);
  };
  const publicStub = await startStub((request, socket) => {
    if ("ticks" in request) socket.send(withReqId('{"error":{"code":"InvalidSymbol","message":"Symbol invalid."},"msg_type":"ticks"}', request));
    else socket.send(withReqId('{"echo_req":{"time":1},"msg_type":"time","time":1793700000}', request));
  });
  try {
    for (const format of FORMATS) {
      const started = await startAccountServers({ ws: session });
      const options = { ...started.options };
      const ws = async (payload: string) => cli(["api", "ws", payload, "--output", format], publicStub.url, options);
      for (const result of [
        await ws('{"time":1}'),
        await ws('{"ticks":"R_999"}'),
        await ws('{"balance":1}'),
        await ws('{"ping":1}'),
        await ws('{"portfolio":1}'),
        await ws('{"buy":"x","price":10}'),
        await ws(`{"time":"${ACCESS_TOKEN}"}`),
        await ws(`{"time":1,"${ACCESS_TOKEN}":1}`),
        await ws(`{"time":1,"${WORD_TOKEN}":1}`),
        await ws(`{"portfolio":1,"${WORD_TOKEN}":1}`),
        await ws(
          `{"proposal":1,"amount":10,"basis":"stake","contract_type":"MULTUP","currency":"USD","underlying_symbol":"R_100","limit_order":{"${WORD_TOKEN}":1}}`,
        ),
        await ws(`{"ticks":["R_100",{"${WORD_TOKEN}":1}]}`),
        await ws(`{"${WORD_TOKEN}":1}`),
        await ws(`{"proposal":1,"barrier":"${ACCESS_TOKEN}","contract_type":"CALL","currency":"USD","underlying_symbol":"R_100"}`),
        await cli(["api", "rest", "GET", "/trading/v1/options/accounts", "--output", format], NO_WS, options),
        await cli(["api", "rest", "POST", `/trading/v1/options/accounts/${ACCESS_TOKEN}/otp`, "--output", format], NO_WS, options),
      ]) {
        seen.push(result.stdout, result.stderr);
      }
      const streaming = startCli(["api", "ws", '{"balance":1,"subscribe":1}', "--output", format], NO_WS, options);
      await vi.waitFor(() => expect(streaming.stdout()).not.toBe(""));
      streaming.interrupt();
      expect(await streaming.done).toBe(0);
      seen.push(streaming.stdout(), streaming.stderr());
      await closeAccountServers();

      for (const reply of [
        { status: 200, body: { data: [{ account_id: "DOT90000001", note: ACCESS_TOKEN }] } },
        { status: 500, body: { error: { code: "Oops", message: `bad ${ACCESS_TOKEN}` } } },
        ...ALL_TOKENS.flatMap((token) => [
          { status: 200, body: { data: [{ account_id: "DOT90000001", note: token }] } },
          { status: 500, body: { error: { code: "Oops", message: `bad ${token}` } } },
          { status: 500, body: `bad ${token}` },
        ]),
      ]) {
        const echoing = await startAccountServers({
          auth: await refreshingAuth(),
          route: (request, response) => (request.path === "/trading/v1/options/accounts" ? (json(response, reply.status, reply.body), true) : false),
        });
        const result = await cli(["api", "rest", "GET", "/trading/v1/options/accounts", "--output", format], NO_WS, echoing.options);
        expect(result.code).toBe(1);
        seen.push(result.stdout, result.stderr);
        await closeAccountServers();
      }
    }
  } finally {
    await publicStub.close();
  }
  expect(seen.join("")).toContain("Symbol invalid.");
  expect(seen.join("")).toContain("The Deriv API sent a reply that holds a secret, so the CLI won't print it.");
  for (const text of seen) for (const secret of [...ALL_TOKENS, WORD_TOKEN, OTP, "otp="]) expect(text).not.toContain(secret);
});

test("[AUTO-014] no deriv auto outcome shows the token or the one-time URL in any format", { timeout: 120_000 }, async () => {
  const seen: string[] = [];
  const asked: string[] = [];
  const strategies = readFileSync(new URL("./fixtures/auto-strategies.json", import.meta.url), "utf8").trim();
  const run = (status: string) =>
    `{"run_id":"r1","status":"${status}","strategy_id":"martingale","start_time":1793619442,"contract_template":{"underlying_symbol":"R_100","contract_type":"CALL","currency":"USD"},"strategy_parameters":{"initial_stake":"1","max_stake":"5","stop_loss":"5"}}`;
  const session: AccountServerOptions["ws"] & object = (request, socket) => {
    const send = (name: string, body: string, extra = "") => socket.send(withReqId(`{"${name}":${body},"msg_type":"${name}"${extra}}`, request));
    if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, msg_type: "forget", req_id: request.req_id }));
    if ("auto_start" in request && request.strategy_id === "dalembert") return;
    if ("auto_start" in request) return send("auto_start", run("running"));
    if ("auto_get" in request && request.subscribe === 1) return send("auto_get", run("running"), ',"subscription":{"id":"sub-1"}');
    if ("auto_get" in request) return send("auto_get", run("stopped"));
    if ("auto_list" in request) {
      return void socket.send(
        withReqId(`{"error":{"code":"Bad","message":"otp ${OTP} ${ENCODED_OTP_VALUE} or ${ALL_TOKENS.join(" ")}"},"msg_type":"auto_list"}`, request),
      );
    }
  };
  const publicStub = await startStub((request, socket) => socket.send(withReqId(strategies, request)));
  const start = (id: string) => ["auto", "start", id, "R_100", "--type", "CALL", "--duration", "5t", "--amount", "1"];
  const params = ["--params", '{"take_profit":"5","stop_loss":"5"}'];
  try {
    for (const format of FORMATS) {
      const started = await startAccountServers({
        auth: await refreshingAuth(),
        ws: session,
        timeoutMs: 300,
        otpUrl: (_id, type, origin) => `${origin}/trading/v1/options/ws/${type}?otp=${ENCODED_OTP}`,
      });
      const options = started.options;
      const terminal = (answer: string): CliOptions => ({
        ...options,
        auth: {
          ...options.auth,
          terminal: { stdin: true, stderr: true },
          prompts: { ...testAuth().prompts, confirmTrade: async (message: string) => (asked.push(message), answer) },
        },
      });
      const auto = (argv: string[], extra: CliOptions = options) => cli([...argv, "--output", format], publicStub.url, extra);
      const results = [
        await auto(["auto", "strategies"]),
        await auto(["auto", "strategies", "martingale"]),
        await auto([...start("martingale"), ...params]),
        await auto([...start("martingale"), ...params, "--account", "ROT90000002"]),
      ];
      writeConfig(started, { real_trading: true });
      results.push(
        await auto([...start("martingale"), ...params, "--account", "ROT90000002"], terminal("n")),
        await auto([...start("dalembert"), ...params, "--param", "unit=1"]),
        await auto(["auto", "resume", "r1"]),
        await auto(["auto", "list"]),
      );
      for (const result of results) seen.push(result.stdout, result.stderr);
      const following = startCli(["auto", "get", "r1", "--follow", "--output", format], publicStub.url, options);
      await vi.waitFor(() => expect(following.stdout()).toContain("running"));
      following.interrupt();
      expect(await following.done).toBe(0);
      seen.push(following.stdout(), following.stderr());
      await closeAccountServers();
    }
  } finally {
    await publicStub.close();
  }
  const all = seen.join("\n");
  expect(all).toContain("Run r1 started.");
  expect(all).toContain("Real-money trading is turned off");
  expect(all).toContain("Cancelled. Nothing was started.");
  expect(all).toContain("The run may have started");
  expect(all).toContain("Stopped following run r1.");
  expect(all).toContain("Run r1 has stopped and can't be resumed");
  expect(all).toContain("The Deriv API returned an error.");
  expect(asked.length).toBe(3);
  for (const text of [...seen, ...asked]) {
    for (const secret of [OTP, ENCODED_OTP_VALUE, ENCODED_OTP, "otp=", ...ALL_TOKENS]) expect(text).not.toContain(secret);
  }
});

function guarded(secrets: string[] = ["tok-1"]) {
  const out: string[] = [];
  const err: string[] = [];
  const auth = testAuth();
  const { guardedIo, guardedAuth } = withSecretGuard(
    { stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) }, isTTY: false },
    auth,
  );
  registerSecrets(guardedAuth, secrets);
  return { out, err, io: guardedIo, auth: guardedAuth, raw: auth };
}

describe("the per-run secret guard", () => {
  test("[CRED-006] an unguarded auth context registers nothing and checks nothing", () => {
    const auth = testAuth();
    expect(() => registerSecrets(auth, ["tok-1"])).not.toThrow();
    const writer = { write: vi.fn() };
    expect(() => checkWriter(writer, "tok-1")).not.toThrow();
    expect(hasOutputSecret("tok-1", [])).toBe(false);
  });

  test("[CRED-006] each guarded run keeps its own secrets", () => {
    const first = guarded(["tok-1"]);
    const second = guarded(["tok-2"]);
    expect(() => first.io.stdout.write("tok-2")).not.toThrow();
    expect(() => second.io.stdout.write("tok-1")).not.toThrow();
    expect(() => first.io.stdout.write("tok-1")).toThrow(SecretOutputError);
    expect(() => second.io.stderr.write("tok-2")).toThrow(SecretOutputError);
    expect(first.out).toEqual(["tok-2"]);
    expect(first.err).toEqual([]);
  });

  test("[CRED-006] a run with no secret writes everything unchecked", () => {
    const run = guarded([]);
    run.io.stdout.write("tok-1");
    expect(run.out).toEqual(["tok-1"]);
  });

  test.each([
    ["raw", "bad tok-1"],
    ["JSON-escaped", JSON.stringify({ message: 'bad a"b' })],
    ["percent-encoded", "bad tok%2D1"],
    ["percent-encoded beside a stray percent sign", "50% tok%2D1"],
    ["inside a table row", "id    note\nA1    50% bonus tok-1"],
  ])("[CRED-006] stdout and stderr refuse text holding a secret %s and write nothing", (_label, text) => {
    const run = guarded(["tok-1", 'a"b']);
    expect(() => run.io.stdout.write(text)).toThrow(SecretOutputError);
    expect(() => run.io.stderr.write(text)).toThrow(HOLDS_SECRET);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual([]);
  });

  test.each(["50%", "12.34% payout", "50% bonus", "%ZZ", "tok-2"])("[CRED-006] a stray percent sign in %j is written unchanged", (text) => {
    const run = guarded(["tok-1"]);
    run.io.stdout.write(text);
    expect(run.out).toEqual([text]);
  });

  test("[CRED-006] hasOutputSecret finds a secret that JSON text double-escapes or writes as \\uXXXX", () => {
    const secret = 'tok"1';
    const nested = JSON.stringify({ note: JSON.stringify({ inner: secret }) });
    expect(nested).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(hasOutputSecret(nested, [secret])).toBe(true);
    expect(hasOutputSecret('{"note":"tok\\u002d1"}', ["tok-1"])).toBe(true);
    expect(hasOutputSecret('{"tok\\u002d1":1}', ["tok-1"])).toBe(true);
    expect(hasOutputSecret('{"a":1}\n{"b":["tok\\u002d1"]}\n', ["tok-1"])).toBe(true);
    expect(hasOutputSecret(JSON.stringify({ a: "50% tok%2D1" }), ["tok-1"])).toBe(true);
    expect(hasOutputSecret(JSON.stringify({ a: "50%", b: [1, null, true] }), ["tok-1"])).toBe(false);
  });

  test("[CRED-006] hasOutputSecret finds a value that literally holds a \\uXXXX escape of a secret", () => {
    expect(hasOutputSecret("note  tok\\u002d1\n", ["tok-1"])).toBe(true);
    expect(hasOutputSecret('{"note":"tok\\\\u002d1"}', ["tok-1"])).toBe(true);
    expect(hasOutputSecret('{"a":1}\n{"note":"tok\\\\u002d1"}\n', ["tok-1"])).toBe(true);
    expect(hasOutputSecret('stop_loss  {"note":"tok\\\\u002d1"}\n', ["tok-1"])).toBe(true);
    expect(hasOutputSecret('{"path":"C:\\\\new \\\\uZZZZ 50%"}', ["tok-1"])).toBe(false);
  });

  test("[CRED-006] checkWriter fails before a byte is written, and only for a guarded writer", () => {
    const run = guarded();
    expect(() => checkWriter(run.io.stdout, "a\ntok-1\nb")).toThrow(SecretOutputError);
    expect(() => checkWriter(run.io.stderr, "tok%2D1")).toThrow(SecretOutputError);
    expect(() => checkWriter(run.io.stdout, "clean 50%")).not.toThrow();
    expect(run.out).toEqual([]);
    expect(() => checkWriter({ write: () => true }, "tok-1")).not.toThrow();
  });

  test("[CRED-006] confirmTrade refuses a question holding a secret before asking it", async () => {
    const asked = vi.fn(async () => "yes");
    const run = guarded();
    const { guardedAuth } = withSecretGuard(run.io, { ...run.raw, prompts: { confirmTrade: asked, confirmTradeLive: asked } });
    registerSecrets(guardedAuth, ["tok-1"]);
    await expect(guardedAuth.prompts.confirmTrade("Buy tok%2D1? Type yes")).rejects.toThrow(SecretOutputError);
    expect(asked).not.toHaveBeenCalled();
    await expect(guardedAuth.prompts.confirmTrade("Buy 50% of R_100? Type yes")).resolves.toBe("yes");
  });

  describe("confirmTradeLive", () => {
    function liveCard(lines: string[]) {
      const listeners = new Set<(lines: readonly string[]) => void>();
      const card: LiveCard = {
        lines,
        onChange: (listener) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
        answer: vi.fn(),
      };
      return { card, emit: (next: string[]) => [...listeners].forEach((listener) => listener(next)) };
    }

    function guardedPrompts(prompts: Prompts) {
      const run = guarded();
      const { guardedAuth } = withSecretGuard(run.io, { ...run.raw, prompts });
      registerSecrets(guardedAuth, ["tok-1"]);
      return guardedAuth.prompts;
    }

    test("[CRED-006] refuses a first card holding a secret before opening the prompt", async () => {
      const open = vi.fn(async () => "yes");
      const { card } = liveCard(["Buy tok-1", "Type yes"]);
      await expect(
        guardedPrompts({ confirmTrade: open, confirmTradeLive: open }).confirmTradeLive(card, new AbortController().signal),
      ).rejects.toThrow(SecretOutputError);
      expect(open).not.toHaveBeenCalled();
    });

    test("[CRED-006] aborts the prompt and rejects when an update holds a secret, never redrawing it", async () => {
      const { card, emit } = liveCard(["Buy R_100", "Type yes"]);
      const redrawn: string[] = [];
      let innerSignal: AbortSignal | undefined;
      const prompts = guardedPrompts({
        confirmTrade: async () => "",
        confirmTradeLive: (watched, signal) => {
          innerSignal = signal;
          watched.onChange((lines) => redrawn.push(lines.join("\n")));
          return new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
        },
      });
      const asked = prompts.confirmTradeLive(card, new AbortController().signal);
      emit(["Buy R_100, 50% payout", "Type yes"]);
      emit(["Buy tok%2D1", "Type yes"]);
      await expect(asked).rejects.toThrow(SecretOutputError);
      expect(innerSignal?.aborted).toBe(true);
      expect(redrawn).toEqual(["Buy R_100, 50% payout\nType yes"]);
    });

    test("[CRED-006] passes the answer, the live fields and the caller's abort through", async () => {
      const { card } = liveCard(["Buy R_100", "Type yes"]);
      const outer = new AbortController();
      const prompts = guardedPrompts({
        confirmTrade: async () => "",
        confirmTradeLive: (watched, signal) => {
          expect(watched.lines).toEqual(["Buy R_100", "Type yes"]);
          watched.answer();
          return new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("closed"))));
        },
      });
      const asked = prompts.confirmTradeLive(card, outer.signal);
      outer.abort();
      await expect(asked).rejects.toThrow("closed");
      expect(card.answer).toHaveBeenCalledOnce();
    });
  });
});

describe("styled writers", () => {
  test("[CLS-013] a guarded writer keeps its style and still withholds a secret", () => {
    const out: string[] = [];
    const style = { color: true, bordered: true };
    const { guardedIo, guardedAuth } = withSecretGuard(
      { stdout: { write: (text: string) => out.push(text), style }, stderr: { write: () => {} }, isTTY: true },
      testAuth(),
    );
    registerSecrets(guardedAuth, ["tok-1"]);
    expect(guardedIo.stdout.style).toEqual(style);
    expect(guardedIo.stderr.style).toBeUndefined();
    expect(() => guardedIo.stdout.write("\x1b[36mtok-1\x1b[39m")).toThrow(SecretOutputError);
    expect(out).toEqual([]);
  });
});

import { mkdtempSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import type { AuthContext } from "../../src/context.js";
import * as publicApi from "../../src/public-api.js";
import type { CliOptions } from "./cli.js";
import { json, startHttpStub, type HttpStub, type RecordedRequest } from "./http-stub.js";
import { memoryKeychain, type MemoryKeychain } from "./keychain.js";
import { fixture, startStub, withReqId, type StubHandler, type WsStub } from "./ws-stub.js";

export const ACCOUNTS_PATH = "/trading/v1/options/accounts";
export const STORED_TOKEN = "tok-SECRET-1";
export const OTP = "otp-SECRET-4";
export const CREATED_ACCOUNT =
  '{"data":[{"account_id":"DOT90000003","account_type":"demo","status":"active","currency":"USD","group":"row","balance":10000.00}]}';

export function stubAccountConnection(answer: publicApi.Connection["request"], accountType: "demo" | "real" = "demo") {
  const origin = "ws://127.0.0.1:1";
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async (_url, init) =>
        new Response(
          init?.method === "GET"
            ? fixture("accounts.json")
            : JSON.stringify({ data: { url: `${origin}/trading/v1/options/ws/${accountType}?otp=${OTP}` } }),
        ),
    );
  const request = vi.fn(answer);
  const connection = vi.spyOn(publicApi, "connect").mockReturnValue({
    request,
    subscribe: async () => {
      throw new Error("Unexpected subscription.");
    },
    close: () => {},
  });
  onTestFinished(() => {
    connection.mockRestore();
    fetch.mockRestore();
  });
  const keychain = memoryKeychain({
    staging: JSON.stringify({ accessToken: STORED_TOKEN, expiresAt: null, scopes: ["trade", "account_manage"], environment: "staging" }),
  });
  return { request, options: { accountWsOrigin: origin, auth: { keychain } } };
}

export type RouteHandler = (request: RecordedRequest, response: ServerResponse) => boolean;
export type OtpUrl = (id: string, type: string, origin: string) => string;

export interface AccountServerOptions {
  /** The account list reply's `data`; the default is `tests/fixtures/accounts.json`. */
  accounts?: object[];
  /** The account list reply's body as text, used instead of `accounts`. */
  listBody?: string;
  /** Replaces the one-time URL the OTP reply holds; gets the account ID, its type and the WebSocket stub's origin. */
  otpUrl?: OtpUrl;
  /** Handles a gateway request before the defaults; returns true when it replied or will reply. */
  route?: RouteHandler;
  /** Replies on the account session; the default answers each request with its fixture. */
  ws?: StubHandler;
  auth?: Partial<AuthContext>;
  timeoutMs?: number;
}

export interface AccountServers {
  gateway: HttpStub;
  ws: WsStub;
  keychain: MemoryKeychain;
  configDir: string;
  /** Options for `cli(...)`: the gateway, the account WebSocket origin, the config folder and a stored credential. */
  options: CliOptions;
  /** The gateway requests with `method` whose path ends with `suffix`. */
  requests(method: string, suffix?: string): RecordedRequest[];
  otpRequests(): RecordedRequest[];
}

const started: { close(): Promise<void> }[] = [];

/** Stops every server `startAccountServers` started; call it in `afterEach`. */
export async function closeAccountServers(): Promise<void> {
  for (const server of started.splice(0)) await server.close();
}

const FIXTURE_REQUESTS = [
  "active_symbols",
  "balance",
  "portfolio",
  "statement",
  "profit_table",
  "proposal",
  "buy",
  "sell",
  "cancel",
  "contract_update_history",
  "contract_update",
  "proposal_open_contract",
];

/** The requests that move money. */
export const MONEY_MOVING = ["buy", "sell", "cancel", "contract_update"];

/** Replies to each account request and `forget` with its fixture and the request's `req_id`, adding a subscription ID when `subscribe` is `1`. */
export const fixtureReplies: StubHandler = (request, socket) => {
  if ("forget" in request) return void socket.send(JSON.stringify({ forget: 1, msg_type: "forget", req_id: request.req_id }));
  const name = FIXTURE_REQUESTS.find((key) => key in request);
  if (name === undefined) return;
  let text = fixture(`${name.replaceAll("_", "-")}.json`);
  if (request.subscribe === 1) text = text.replace(/}\s*$/, ',"subscription":{"id":"sub-1"}}');
  socket.send(withReqId(text, request));
};

/** Every request the stub received, parsed. */
export function sentRequests(ws: WsStub): Record<string, unknown>[] {
  return ws.requests.map((text) => JSON.parse(text) as Record<string, unknown>);
}

/** The money-moving requests (`buy`, `sell`, `cancel`, `contract_update`) the stub received. */
export function tradeRequests(ws: WsStub): Record<string, unknown>[] {
  return sentRequests(ws).filter((request) => MONEY_MOVING.some((key) => key in request));
}

/** Writes the build's config file into the run's config folder: an object as JSON, or text as given. */
export function writeConfig(started: Pick<AccountServers, "configDir">, content: object | string, name = "config.staging.json"): string {
  const path = join(started.configDir, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

/** Starts an HTTP stub as the gateway and a WebSocket stub as the account session, with a stored credential. */
export async function startAccountServers(options: AccountServerOptions = {}): Promise<AccountServers> {
  const ws = await startStub(options.ws ?? fixtureReplies, "/trading/v1/options/ws/demo");
  started.push(ws);
  const origin = new URL(ws.url).origin.replace(/^http/, "ws");
  const listBody = options.listBody ?? (options.accounts ? JSON.stringify({ data: options.accounts }) : fixture("accounts.json"));
  const typeOf = (id: string): string => {
    try {
      const list = (JSON.parse(listBody) as { data: { account_id: string; account_type: string }[] }).data;
      return list.find((account) => account.account_id === id)?.account_type ?? "demo";
    } catch {
      return "demo";
    }
  };
  const gateway = await startHttpStub((request, response) => {
    if (options.route?.(request, response)) return;
    if (request.method === "GET" && request.path === ACCOUNTS_PATH) return json(response, 200, listBody);
    if (request.method === "POST" && request.path === ACCOUNTS_PATH) return json(response, 201, CREATED_ACCOUNT);
    const match = new RegExp(`^${ACCOUNTS_PATH}/([^/]+)/(otp|reset-demo-balance)$`).exec(request.path);
    if (request.method === "POST" && match?.[1] && match[2] === "otp") {
      const id = decodeURIComponent(match[1]);
      const type = typeOf(id);
      const url = options.otpUrl?.(id, type, origin) ?? `${origin}/trading/v1/options/ws/${type}?otp=${OTP}`;
      return json(response, 200, { data: { url } });
    }
    if (request.method === "POST" && match?.[1] && match[2] === "reset-demo-balance") {
      return json(response, 200, `{"data":{"balance":10000.00,"currency":"USD"}}`);
    }
    json(response, 404, {});
  });
  started.push(gateway);
  const keychain = memoryKeychain({
    staging: JSON.stringify({ accessToken: STORED_TOKEN, expiresAt: null, scopes: ["trade", "account_manage"], environment: "staging" }),
  });
  const configDir = mkdtempSync(join(tmpdir(), "deriv-config-"));
  const requests = (method: string, suffix = "") => gateway.requests.filter((request) => request.method === method && request.path.endsWith(suffix));
  return {
    gateway,
    ws,
    keychain,
    configDir,
    options: {
      accountWsOrigin: origin,
      ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
      auth: { apiBaseUrl: gateway.url, keychain, configDir, ...options.auth },
    },
    requests,
    otpRequests: () => requests("POST", "/otp"),
  };
}

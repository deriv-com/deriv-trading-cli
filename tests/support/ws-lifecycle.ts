import { vi } from "vitest";
import { ACCOUNTS_PATH, OTP, STORED_TOKEN } from "./accounts.js";
import type { CliOptions } from "./cli.js";
import { memoryKeychain } from "./keychain.js";
import { fixture } from "./ws-stub.js";

export const LIFETIME_MESSAGE = "The Deriv API closes connections after 1 hour. Run the command again to keep following.";
export const HOUR_MS = 3_600_000;

export function serverClosing(reqId?: unknown, message = "Server is closing.") {
  return JSON.stringify({ error: { code: "ServerClosing", message }, req_id: reqId });
}

export function stubLifecycleGateway({ real = false } = {}) {
  const origin = "wss://example.test";
  const accountId = real ? "ROT90000002" : "DOT90000001";
  const otpPath = `${ACCOUNTS_PATH}/${accountId}/otp`;
  const url = `${origin}/trading/v1/options/ws/${real ? "real" : "demo"}?otp=${OTP}`;
  const requests: string[] = [];
  vi.stubGlobal("fetch", (target: URL, init: RequestInit) => {
    requests.push(`${init.method} ${target.pathname}`);
    if (init.method === "GET" && target.pathname === ACCOUNTS_PATH) return Promise.resolve(new Response(fixture("accounts.json")));
    if (init.method === "POST" && target.pathname === otpPath) return Promise.resolve(Response.json({ data: { url } }));
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  const options: CliOptions = {
    accountWsOrigin: origin,
    auth: {
      keychain: memoryKeychain({
        staging: JSON.stringify({ accessToken: STORED_TOKEN, expiresAt: null, scopes: ["trade", "account_manage"], environment: "staging" }),
      }),
    },
  };
  return { options, url, accountId, requests, otpRequests: () => requests.filter((request) => request === `POST ${otpPath}`) };
}

class TestSocket {
  readyState = WebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readonly requests: string[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly send = (text: string) => {
    this.resetIdleTimer();
    this.requests.push(text);
    this.receive(JSON.parse(text) as Record<string, unknown>, this);
  };

  constructor(
    readonly url: string,
    private readonly receive: (request: Record<string, unknown>, socket: TestSocket) => void,
    private readonly idleTimeoutMs: number | undefined,
  ) {}

  private resetIdleTimer() {
    if (this.idleTimeoutMs === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), this.idleTimeoutMs);
  }

  open() {
    this.readyState = WebSocket.OPEN;
    this.resetIdleTimer();
    this.onopen?.();
  }

  reply(text: string) {
    queueMicrotask(() => {
      if (this.readyState === WebSocket.OPEN) this.onmessage?.({ data: text });
    });
  }

  startClosing() {
    this.readyState = WebSocket.CLOSING;
  }

  close() {
    clearTimeout(this.idleTimer);
    this.readyState = WebSocket.CLOSED;
    this.onclose?.();
  }

  fail() {
    this.onerror?.();
  }
}

export function stubLifecycle(
  receive: ConstructorParameters<typeof TestSocket>[1],
  { autoOpen = true, idleTimeoutMs }: { autoOpen?: boolean; idleTimeoutMs?: number } = {},
) {
  const sockets: TestSocket[] = [];
  class StubWebSocket extends TestSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    constructor(url: string) {
      super(url, receive, idleTimeoutMs);
      sockets.push(this);
      if (autoOpen)
        queueMicrotask(() => {
          if (this.readyState === StubWebSocket.CONNECTING) this.open();
        });
    }
  }
  vi.stubGlobal("WebSocket", StubWebSocket);
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  return {
    sockets,
    socket: (url?: string) => {
      const socket = url === undefined ? sockets[0] : sockets.find((candidate) => candidate.url === url);
      if (!socket) throw new Error("No matching WebSocket was created.");
      return socket;
    },
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    waitFor: async (assert: () => void) => {
      await vi.advanceTimersByTimeAsync(0);
      assert();
    },
    restore: () => {
      for (const socket of sockets) socket.close();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

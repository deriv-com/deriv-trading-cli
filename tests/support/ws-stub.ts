import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

/** Decides what the stub sends back for one request; `socket` lets it send later or close. */
export type StubHandler = (request: Record<string, unknown>, socket: WebSocket, text: string) => void;

export interface WsStub {
  url: string;
  requests: string[];
  paths: string[];
  headers: IncomingHttpHeaders[];
  connections: number;
  closed: number;
  close(): Promise<void>;
}

/** Reads a recorded reply as text, so its numbers keep their digits. */
export function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8").trim();
}

/** Echoes the request's `req_id` into a fixture's text. */
export function withReqId(text: string, request: Record<string, unknown>): string {
  return text.replace(/}\s*$/, `,"req_id":${String(request.req_id)}}`);
}

/** Replies to every request with the fixture's text and the request's `req_id`. */
export function replyWith(name: string): StubHandler {
  return (request, socket) => socket.send(withReqId(fixture(name), request));
}

export interface StalledServer {
  /** A `ws://` URL whose server accepts the TCP connection and never answers the WebSocket upgrade. */
  url: string;
  origin: string;
  connections: number;
  close(): Promise<void>;
}

/** Starts a TCP server on 127.0.0.1 that accepts connections and never answers them. */
export async function startStalledServer(path = "/trading/v1/options/ws/public"): Promise<StalledServer> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    stalled.connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stalled: StalledServer = {
    url: `ws://127.0.0.1:${port}${path}`,
    origin: `ws://127.0.0.1:${port}`,
    connections: 0,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
  return stalled;
}

/** Starts a TCP server on 127.0.0.1 that closes each connection before the WebSocket handshake finishes. */
export async function startClosingServer(path = "/trading/v1/options/ws/public"): Promise<StalledServer> {
  const server = createServer((socket) => {
    closing.connections++;
    socket.on("error", () => {});
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const closing: StalledServer = {
    url: `ws://127.0.0.1:${port}${path}`,
    origin: `ws://127.0.0.1:${port}`,
    connections: 0,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  return closing;
}

/** Starts a WebSocket server on 127.0.0.1 with a free port. */
export async function startStub(handler: StubHandler, path = "/trading/v1/options/ws/public"): Promise<WsStub> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const stub: WsStub = {
    url: `ws://127.0.0.1:${port}${path}`,
    requests: [],
    paths: [],
    headers: [],
    connections: 0,
    closed: 0,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
  server.on("connection", (socket, req) => {
    stub.connections++;
    stub.paths.push(req.url ?? "");
    stub.headers.push(req.headers);
    socket.on("close", () => stub.closed++);
    socket.on("message", (data) => {
      const text = data.toString();
      stub.requests.push(text);
      handler(JSON.parse(text) as Record<string, unknown>, socket, text);
    });
  });
  return stub;
}

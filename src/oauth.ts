import { createHash, randomBytes } from "node:crypto";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AuthContext, CliContext } from "./context.js";
import { secretTokens, type Credential } from "./credentials.js";
import { CliError } from "./errors.js";
import { ExitCode } from "./exit-codes.js";
import { SIGN_IN_SCOPES, noClientId, unauthorized, usableScopes, withTimeout } from "./gateway.js";
import { isPlainObject } from "./objects.js";
import type { Writer } from "./output.js";
import { registerSecrets } from "./secrets.js";

export interface Pkce {
  verifier: string;
  challenge: string;
  state: string;
}

export function createPkce(): Pkce {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: randomBytes(16).toString("base64url"),
  };
}

export const NOT_REVOKED_WARNING =
  "Warning: your token couldn't be revoked on the Deriv sign-in server, so it works until it expires. It's still deleted from this computer.\n";

function signInCancelled(): CliError {
  return new CliError(ExitCode.Unexpected, "Sign-in was cancelled.");
}

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PATH = "/deriv-trading-cli/callback";

export const CALLBACK_REDIRECT = `http://${CALLBACK_HOST}${CALLBACK_PATH}`;

export function redirectUri(port: number): string {
  return `http://${CALLBACK_HOST}:${port}${CALLBACK_PATH}`;
}

export function authorizeUrl(auth: AuthContext, pkce: Pkce, redirect: string): string {
  const url = new URL("/oauth2/auth", auth.authBaseUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: auth.clientId ?? "",
    redirect_uri: redirect,
    scope: SIGN_IN_SCOPES.join(" "),
    state: pkce.state,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:",
  "Referrer-Policy": "no-referrer",
  Connection: "close",
};

const PAGE_STYLE = `
:root{color-scheme:light dark;--bg:#fff;--text:#181C25;--muted:#5C5F66}
@media (prefers-color-scheme:dark){:root{--bg:#0E0E0E;--text:#fff;--muted:#A3A6AD}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--text);
font-family:"Inter",system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;line-height:1.5}
main{width:100%;max-width:440px;padding:48px 32px;text-align:center}
.brand{display:flex;align-items:baseline;justify-content:center;gap:4px;margin:0 0 32px;color:var(--text)}
.logo{display:block;width:73px;height:24px}
.product{font-size:28px;line-height:1;font-weight:400;letter-spacing:0;color:var(--text)}
.icon{display:block;width:64px;height:64px;margin:0 auto 24px}
h1{margin:0 0 12px;font-size:24px;line-height:1.3}
p{margin:0;color:var(--muted)}
@media (max-width:480px){body{padding:16px}main{padding:40px 20px}}`;

const LOGO =
  '<svg class="logo" role="img" aria-label="Deriv" width="73" height="24" viewBox="0 0 73 24" fill="none">' +
  '<path d="M14.5155 0.756632L13.2751 7.77265H8.96915C4.952 7.77265 1.12301 11.0187 0.413327 15.0251L0.112941 16.7305C-0.593431 20.737 2.08685 23.983 6.104 23.983H9.69533C12.6232 23.983 15.4124 21.6192 15.9274 18.6992L19.2348 0L14.5155 0.756632ZM11.4602 18.0374C11.3018 18.9395 10.4875 19.6737 9.5831 19.6737H7.40124C5.59567 19.6737 4.38756 18.2119 4.70443 16.4078L4.89259 15.3445C5.21276 13.5437 6.93581 12.0787 8.74138 12.0787H12.5137L11.4602 18.0374ZM47.677 23.9827L50.5025 7.99616H54.9718L52.1463 23.9827H47.6735H47.677ZM48.1604 8.1805C47.9363 9.44851 47.7113 10.7165 47.4873 11.9846C45.37 11.3283 43.1854 11.5373 42.5142 11.6708C41.7894 15.7757 41.0636 19.8817 40.3378 23.9866H35.8655C36.4729 20.5519 38.5477 8.82195 38.5477 8.82195C40.0023 8.2212 43.5744 7.00197 48.1604 8.1805ZM30.0392 7.76993H26.5602C23.1702 7.76993 19.9388 10.509 19.3412 13.8899L18.6382 17.8635C18.0407 21.2445 20.3018 23.9836 23.6918 23.9836H31.0923L31.8515 19.6874H24.8965C23.7677 19.6874 23.0118 18.7754 23.2132 17.6462L23.2363 17.5113H34.4493L35.0896 13.8899C35.687 10.509 33.426 7.76993 30.036 7.76993H30.0392ZM30.6037 13.5476L30.5773 13.778H23.9097L23.946 13.5739C24.1472 12.448 25.1772 11.4571 26.3093 11.4571H28.9137C30.0327 11.4571 30.7887 12.4315 30.6037 13.5476ZM72.4101 7.99616C70.8865 12.0361 67.395 18.9084 64.0127 23.9827H59.5401C57.9876 19.1532 56.985 12.4241 56.7938 7.99616H61.2665C61.3472 9.44052 61.9955 14.7979 62.7354 18.5407C64.7647 14.8995 67.0019 10.1224 67.9341 7.99616H72.4101Z" fill="#FF444F"/></svg>';

const CHECK_ICON =
  '<svg class="icon" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="32" fill="#008832"/>' +
  '<path d="M19 33l9 9 17-19" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const CROSS_ICON =
  '<svg class="icon" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="32" fill="#FF444F"/>' +
  '<path d="M22 22l20 20M42 22L22 42" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/></svg>';

/** A self-contained callback page that also drops the query string from the address bar and history. */
function callbackPage(icon: string, heading: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Deriv CLI</title>' +
    `<style>${PAGE_STYLE}</style>` +
    '<script>history.replaceState(null, "", location.pathname);</script></head>' +
    `<body><main><div class="brand">${LOGO}<span class="product">CLI</span></div>${icon}<h1>${heading}</h1><p>${body}</p></main></body></html>`
  );
}

export const SUCCESS_PAGE = callbackPage(CHECK_ICON, "You're signed in", "You can close this tab and go back to your terminal.");

export const FAILURE_PAGE = callbackPage(CROSS_ICON, "Sign-in failed", "You can close this tab. Your terminal shows what went wrong.");

export interface CallbackListener {
  /** The port the OS gave the listener on the callback host. */
  port: number;
  /** Resolves with the first `/deriv-trading-cli/callback` query that carries the expected `state`; rejects on timeout or Ctrl+C. */
  callback: Promise<URLSearchParams>;
  /** Aborts with the sign-in cancelled error on Ctrl+C, until `close`. */
  interrupted: AbortSignal;
  /** Answers the callback with the success or failure page. */
  finish(succeeded: boolean): Promise<void>;
  close(): void;
}

/** Starts a server on the callback host at a port the OS picks; rejects with the listen error. */
async function listen(handler: RequestListener): Promise<Server> {
  const server = createServer(handler);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, CALLBACK_HOST, () => resolve());
    });
  } catch (error) {
    server.close();
    throw listenError(error);
  }
  return server;
}

function stop(server: Server): void {
  server.close();
  server.closeAllConnections();
}

function listenError(cause?: unknown): CliError {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const detail = typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
  return new CliError(ExitCode.Unexpected, `The sign-in can't listen on ${CALLBACK_HOST}${detail}.`);
}

/** Listens on the callback host at a free port for one `/deriv-trading-cli/callback` request carrying `state`, then stops accepting connections; resolves once listening. */
export async function waitForCallback(auth: AuthContext, state: string, onInterrupt: CliContext["onInterrupt"]): Promise<CallbackListener> {
  let pending: ServerResponse | undefined;
  let answered: Promise<void> | undefined;
  let resolveCallback: (query: URLSearchParams) => void = () => {};
  let rejectCallback: (error: CliError) => void = () => {};
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  callback.catch(() => {});

  const handler: RequestListener = (request, response) => {
    const url = URL.parse(request.url ?? "/", `http://${CALLBACK_HOST}`);
    if (
      url === null ||
      pending !== undefined ||
      request.method !== "GET" ||
      url.pathname !== CALLBACK_PATH ||
      url.searchParams.get("state") !== state
    ) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" }).end("Not found\n");
      return;
    }
    pending = response;
    answered = new Promise<void>((resolve) => response.once("close", resolve));
    server.close();
    resolveCallback(url.searchParams);
  };

  const server = await listen(handler);
  const address = server.address();
  if (address === null || typeof address === "string") {
    stop(server);
    throw listenError();
  }
  const { port } = address;

  const timer = setTimeout(
    () => rejectCallback(new CliError(ExitCode.Unexpected, "The sign-in timed out waiting for the browser. Run `deriv auth login` to try again.")),
    auth.loginTimeoutMs,
  );
  const interrupt = new AbortController();
  const removeInterrupt = onInterrupt(() => {
    rejectCallback(signInCancelled());
    interrupt.abort(signInCancelled());
  });

  return {
    port,
    callback,
    interrupted: interrupt.signal,
    finish: async (succeeded) => {
      if (pending === undefined || answered === undefined) return;
      // A dropped connection never calls back from `end`, so `close` settles it too.
      if (!pending.destroyed && pending.socket?.destroyed === false) {
        pending.writeHead(200, PAGE_HEADERS).end(succeeded ? SUCCESS_PAGE : FAILURE_PAGE);
      }
      await answered;
    },
    close: () => {
      clearTimeout(timer);
      removeInterrupt();
      stop(server);
    },
  };
}

/** Checks the callback against the request; the messages hold no query value, so nothing in the URL is echoed. */
export function checkCallback(query: URLSearchParams, auth: AuthContext, state: string): string {
  // The listener already answers a wrong `state` with 404; this is defence in depth for any other caller.
  if (query.get("state") !== state) {
    throw new CliError(
      ExitCode.Unexpected,
      "The sign-in reply's state doesn't match the request, so it was refused. Run `deriv auth login` to try again.",
    );
  }
  if (query.has("error")) throw new CliError(ExitCode.Unexpected, "The sign-in was denied or cancelled in the browser.");
  const issuer = query.get("iss");
  if (issuer !== null && issuer !== auth.issuer) {
    throw new CliError(ExitCode.Unexpected, "The sign-in reply came from an unexpected issuer, so it was refused.");
  }
  const code = query.get("code");
  if (!code) throw new CliError(ExitCode.Unexpected, "The sign-in reply had no authorisation code. Run `deriv auth login` to try again.");
  return code;
}

/** Trades the authorisation code and verifier for a token; `signal` ends the request on a timeout of `timeoutMs` or on Ctrl+C. */
export async function exchangeCode(
  auth: AuthContext,
  code: string,
  verifier: string,
  redirect: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Credential> {
  const url = new URL("/oauth2/token", auth.authBaseUrl);
  const stopped = () =>
    signal.reason instanceof CliError
      ? signal.reason
      : new CliError(ExitCode.Unexpected, `No reply from the Deriv sign-in server within ${timeoutMs / 1000} seconds.`);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect,
        client_id: auth.clientId ?? "",
        code_verifier: verifier,
      }),
      redirect: "error",
      signal,
    });
  } catch {
    if (signal.aborted) throw stopped();
    throw new CliError(ExitCode.Unexpected, `Could not connect to the Deriv sign-in server at ${url.host}.`);
  }
  const body = await readJson(response);
  if (signal.aborted) throw stopped();
  if (response.status !== 200) {
    const oauthError = typeof body?.error === "string" && /^[\w.-]+$/.test(body.error) ? body.error : undefined;
    throw new CliError(
      ExitCode.Unexpected,
      oauthError
        ? `The Deriv sign-in server refused the sign-in (${oauthError}). Run \`deriv auth login\` to try again.`
        : `The Deriv sign-in server returned HTTP ${response.status}.`,
    );
  }
  if (typeof body?.access_token !== "string" || body.access_token === "") {
    throw new CliError(ExitCode.Unexpected, "The Deriv sign-in server sent a reply that the CLI can't read.");
  }
  const refreshToken = typeof body.refresh_token === "string" && body.refresh_token !== "" ? body.refresh_token : undefined;
  const secrets = secretTokens({ accessToken: body.access_token, ...(refreshToken !== undefined && { refreshToken }) });
  registerSecrets(auth, secrets);
  return {
    accessToken: body.access_token,
    ...accessExpiry(auth, body),
    ...(refreshToken !== undefined && { refreshToken, refreshExpiresAt: refreshExpiry(auth, body) }),
    scopes: typeof body.scope === "string" ? usableScopes(body.scope, secrets) : [...SIGN_IN_SCOPES],
    environment: auth.environment,
  };
}

const REFRESH_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** The access token's expiry, `expires_in` seconds from now, and the time it was issued; the expiry is null when the reply omits it. */
function accessExpiry(auth: AuthContext, body: Record<string, unknown>): Pick<Credential, "expiresAt" | "issuedAt"> {
  const expiresIn = body.expires_in;
  if (typeof expiresIn !== "number" || !(expiresIn > 0)) return { expiresAt: null };
  const now = auth.now();
  return { expiresAt: new Date(now + expiresIn * 1000).toISOString(), issuedAt: new Date(now).toISOString() };
}

/** The refresh token's expiry: `refresh_token_expires_in` seconds from now, or 30 days when the reply omits it. */
function refreshExpiry(auth: AuthContext, body: Record<string, unknown>): string {
  const seconds = body.refresh_token_expires_in;
  const lifetime = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : REFRESH_TOKEN_LIFETIME_MS;
  return new Date(auth.now() + lifetime).toISOString();
}

/** Trades the stored refresh token for a new access token and a rotated refresh token; the result is not stored. */
export async function refreshTokenGrant(
  auth: AuthContext,
  credential: Credential & { refreshToken: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Credential> {
  if (auth.clientId === undefined) throw noClientId();
  const url = new URL("/oauth2/token", auth.authBaseUrl);
  // `signal` ends the request only until the reply arrives: the server has spent the refresh token by then.
  const request = new AbortController();
  const stop = () => request.abort(signal?.reason);
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refreshToken, client_id: auth.clientId }),
      redirect: "error",
      signal: withTimeout(timeoutMs, request.signal),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new CliError(ExitCode.Unexpected, `No reply from the Deriv sign-in server within ${timeoutMs / 1000} seconds.`);
    }
    throw new CliError(ExitCode.Unexpected, `Could not connect to the Deriv sign-in server at ${url.host}.`);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  const body = await readJson(response);
  const next = rotatedCredential(auth, credential, response.status, body);
  if (next !== undefined) return next;
  if (signal?.aborted) throw signal.reason;
  if ([400, 401, 403].includes(response.status)) throw unauthorized();
  if (response.status !== 200) throw new CliError(ExitCode.Unexpected, `The Deriv sign-in server returned HTTP ${response.status}.`);
  throw new CliError(ExitCode.Unexpected, "The Deriv sign-in server sent a reply that the CLI can't read.");
}

/** The credential a `200` refresh reply carries, or undefined when the reply isn't a readable `200`. */
function rotatedCredential(
  auth: AuthContext,
  credential: Credential & { refreshToken: string },
  status: number,
  body: Record<string, unknown> | undefined,
): Credential | undefined {
  if (status !== 200 || typeof body?.access_token !== "string" || body.access_token === "") return undefined;
  if (body.refresh_token !== undefined && (typeof body.refresh_token !== "string" || body.refresh_token === "")) return undefined;
  const refreshToken = body.refresh_token ?? credential.refreshToken;
  const secrets = secretTokens({ accessToken: body.access_token, refreshToken });
  registerSecrets(auth, secrets);
  return {
    accessToken: body.access_token,
    ...accessExpiry(auth, body),
    refreshToken,
    refreshExpiresAt: refreshExpiry(auth, body),
    scopes: typeof body.scope === "string" ? usableScopes(body.scope, secrets) : credential.scopes,
    environment: auth.environment,
  };
}

/** Asks the auth server to revoke `token` (RFC 7009); resolves false on any failure and never rejects. */
export async function revokeToken(auth: AuthContext, token: string, signal: AbortSignal): Promise<boolean> {
  if (auth.clientId === undefined) return false;
  try {
    const response = await fetch(new URL("/oauth2/revoke", auth.authBaseUrl), {
      method: "POST",
      body: new URLSearchParams({ token, client_id: auth.clientId }),
      redirect: "error",
      signal,
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Revokes each token, then writes `NOT_REVOKED_WARNING` once if any revoke failed. */
export async function revokeOrWarn(auth: AuthContext, tokens: readonly string[], signal: AbortSignal, stderr: Writer): Promise<void> {
  const revoked = await Promise.all(tokens.map((each) => revokeToken(auth, each, signal)));
  if (revoked.includes(false)) stderr.write(NOT_REVOKED_WARNING);
}

async function readJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await response.json();
    return isPlainObject(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Signs in through the browser with Authorization Code and PKCE; `open` shows the URL to the user and must not reject.
 * The browser gets the success page only once `store` has kept the credential; a token `store` rejects is revoked.
 */
export async function browserLogin<T>(
  context: CliContext,
  open: (url: string) => Promise<void>,
  store: (credential: Credential, interrupted: AbortSignal) => Promise<T>,
  stderr: Writer,
): Promise<T> {
  const { auth } = context;
  const pkce = createPkce();
  const listener = await waitForCallback(auth, pkce.state, context.onInterrupt);
  const redirect = redirectUri(listener.port);
  try {
    void open(authorizeUrl(auth, pkce, redirect));
    const query = await listener.callback;
    try {
      const code = checkCallback(query, auth, pkce.state);
      const signal = withTimeout(context.timeoutMs, listener.interrupted);
      const credential = await exchangeCode(auth, code, pkce.verifier, redirect, signal, context.timeoutMs);
      let stored: T;
      try {
        stored = await store(credential, listener.interrupted);
      } catch (error) {
        // Capture this first: a Ctrl+C during `store` must not stop the only revoke of this token before it is sent.
        const wasInterrupted = listener.interrupted.aborted;
        // A fresh handler, so any Ctrl+C from here on ends the revoke.
        const again = new AbortController();
        const removeInterrupt = context.onInterrupt(() => again.abort());
        try {
          await revokeOrWarn(auth, secretTokens(credential), withTimeout(context.timeoutMs, again.signal), stderr);
        } finally {
          removeInterrupt();
        }
        if (wasInterrupted || again.signal.aborted) throw signInCancelled();
        throw error;
      }
      await listener.finish(true);
      return stored;
    } catch (error) {
      await listener.finish(false);
      throw error;
    }
  } finally {
    listener.close();
  }
}

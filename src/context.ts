import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { openSystemBrowser } from "./browser.js";
import { API_HOST, AUTH_HOST, CLIENT_ID, ENVIRONMENT } from "./build-env.js";
import { osKeychain, type Keychain } from "./keychain.js";
import { terminalPrompts, type Prompts } from "./prompts.js";
import { defaultApiContext, type ApiContext } from "./public-api.js";

export type Environment = "production" | "staging";

export interface AuthContext {
  environment: Environment;
  apiBaseUrl: string;
  authBaseUrl: string;
  issuer: string;
  clientId: string | undefined;
  configDir: string;
  keychain: Keychain;
  openBrowser(url: string): Promise<void>;
  readStdin(): Promise<string>;
  terminal: Terminal;
  prompts: Prompts;
  loginTimeoutMs: number;
  now(): number;
  /** IANA time zone for table output, such as `Europe/London`. */
  timeZone: string;
}

/** Whether stdin and stderr are terminals. */
export interface Terminal {
  stdin: boolean;
  stderr: boolean;
}

export interface CliContext extends ApiContext {
  auth: AuthContext;
}

/** The environment variables the CLI reads; only `src/cli.ts` takes them from the process. */
export interface CliEnv {
  XDG_CONFIG_HOME?: string | undefined;
  APPDATA?: string | undefined;
}

export function createContext(
  env: CliEnv,
  platform: NodeJS.Platform,
  terminal: Terminal = { stdin: false, stderr: false },
  timeZone = "UTC",
): CliContext {
  return {
    ...defaultApiContext,
    auth: {
      environment: ENVIRONMENT,
      apiBaseUrl: `https://${API_HOST}`,
      authBaseUrl: `https://${AUTH_HOST}`,
      issuer: `https://${AUTH_HOST}`,
      clientId: CLIENT_ID,
      configDir: configDir(env, platform),
      keychain: osKeychain(platform),
      openBrowser: (url) => openSystemBrowser(url, platform),
      readStdin,
      terminal,
      prompts: terminalPrompts,
      loginTimeoutMs: 300_000,
      now: Date.now,
      timeZone,
    },
  };
}

function configDir(env: CliEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") return win32.join(env.APPDATA || win32.join(homedir(), "AppData", "Roaming"), "deriv");
  const base = env.XDG_CONFIG_HOME && posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : posix.join(homedir(), ".config");
  return posix.join(base, "deriv");
}

async function readStdin(): Promise<string> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

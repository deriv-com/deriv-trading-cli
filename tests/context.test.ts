import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, test } from "vitest";
import { API_HOST, AUTH_HOST, ENVIRONMENT } from "../src/build-env.js";
import { createContext, type CliEnv } from "../src/context.js";

describe("run-time context", () => {
  test("[CRED-002] keeps the credentials folder in XDG_CONFIG_HOME when it is absolute", () => {
    expect(createContext({ XDG_CONFIG_HOME: "/tmp/x" }, "linux").auth.configDir).toBe(join("/tmp/x", "deriv"));
  });

  test("[CRED-002] falls back to ~/.config/deriv when XDG_CONFIG_HOME is unset or relative", () => {
    const fallback = join(homedir(), ".config", "deriv");
    expect(createContext({}, "linux").auth.configDir).toBe(fallback);
    expect(createContext({ XDG_CONFIG_HOME: "relative/dir" }, "darwin").auth.configDir).toBe(fallback);
  });

  test("[CRED-002] keeps the credentials folder in APPDATA on Windows", () => {
    const appData = "C:\\Users\\a\\AppData\\Roaming";
    expect(createContext({ APPDATA: appData }, "win32").auth.configDir).toBe(win32.join(appData, "deriv"));
  });

  test("[AUTH-004] waits 5 minutes for the callback by default and has no fixed callback port", () => {
    const { auth } = createContext({}, "linux");
    expect(auth).not.toHaveProperty("callbackPort");
    expect(auth.loginTimeoutMs).toBe(300_000);
  });

  test("[TSAF-002] takes the terminal flags it's given and assumes no terminal otherwise", () => {
    expect(createContext({}, "linux").auth.terminal).toEqual({ stdin: false, stderr: false });
    expect(createContext({}, "linux", { stdin: true, stderr: true }).auth.terminal).toEqual({ stdin: true, stderr: true });
  });

  test("[AUTH-017] takes the time zone it's given and uses UTC otherwise", () => {
    expect(createContext({}, "linux").auth.timeZone).toBe("UTC");
    expect(createContext({}, "linux", undefined, "Asia/Dubai").auth.timeZone).toBe("Asia/Dubai");
  });

  test("[CEN-001] uses the build's hosts and environment", () => {
    const { auth } = createContext({}, "linux");
    expect(auth.authBaseUrl).toBe(`https://${AUTH_HOST}`);
    expect(auth.issuer).toBe(`https://${AUTH_HOST}`);
    expect(auth.apiBaseUrl).toBe(`https://${API_HOST}`);
    expect(auth.environment).toBe(ENVIRONMENT);
  });

  test("[CRED-003] doesn't take DERIV_TOKEN into the sign-in context", () => {
    const { auth } = createContext({ DERIV_TOKEN: "tok" } as CliEnv, "linux");
    expect(auth).not.toHaveProperty("envToken");
    expect(Object.values(auth)).not.toContain("tok");
  });
});

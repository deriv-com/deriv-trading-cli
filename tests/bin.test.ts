// Runs the built bin through npx; tests/global-setup.ts builds dist/ first.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { copyForPack, packedPaths } from "./support/pack.js";
import { snapshot } from "./support/snapshot.js";

const root = fileURLToPath(new URL("../", import.meta.url));

// The tests below launch the npm or npx CLI, which costs seconds resolving the bin before our own
// CLI starts (dist/cli.js itself runs in well under a second). The default 5s test budget is for
// in-process work and leaves nothing for that launch once the rest of the suite is loading the CPU.
const NPM_LAUNCH_TIMEOUT = 30_000;

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
  bin: Record<string, string>;
};

/** The environment without the color variables, so a developer or CI setting cannot change the text these tests read. */
const plainEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "FORCE_COLOR" && key !== "NO_COLOR"));

let copy: string;
let npxEnv: NodeJS.ProcessEnv;

beforeAll(() => {
  copy = copyForPack();
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
  npxEnv = {
    ...Object.fromEntries(Object.entries(plainEnv).filter(([key]) => !/^npm_config_(cache|update_notifier)$/i.test(key))),
    npm_config_cache: join(copy, ".npm-cache"),
    npm_config_update_notifier: "false",
  };
});

afterAll(() => {
  if (copy) rmSync(copy, { recursive: true, force: true });
});

function deriv(...args: string[]): string {
  return execFileSync("npx", ["--no-install", "deriv", ...args], { cwd: copy, env: npxEnv, encoding: "utf8" });
}

test(
  "[TSI-001] running deriv through npx preserves the shared dist contents and mtimes",
  () => {
    const dist = join(root, "dist");
    const before = snapshot(dist);
    expect(before).toHaveProperty(["cli.js"]);
    expect(deriv("--version")).toBe(`${pkg.version}\n`);
    expect(existsSync(join(copy, ".npm-cache", "_npx"))).toBe(true);
    expect(snapshot(dist)).toEqual(before);
  },
  NPM_LAUNCH_TIMEOUT,
);

test("[CLE-011] declares the deriv bin", () => {
  expect(pkg.bin.deriv).toBe("dist/cli.js");
});

test("[CLE-011] the build makes dist/cli.js executable", () => {
  expect(statSync(new URL("../dist/cli.js", import.meta.url)).mode & 0o111).toBe(0o111);
});

test(
  "[CLE-011] deriv --version prints the package version",
  () => {
    expect(deriv("--version", "--output", "table")).toBe(`${pkg.version}\n`);
  },
  NPM_LAUNCH_TIMEOUT,
);

test(
  "[CLE-011] deriv --version prints the plain version when piped",
  () => {
    expect(deriv("--version")).toBe(`${pkg.version}\n`);
  },
  NPM_LAUNCH_TIMEOUT,
);

test(
  "[CLE-011] deriv --help --output json prints a JSON help object",
  () => {
    const help = JSON.parse(deriv("--help", "--output", "json"));
    expect(help.name).toBe("deriv");
    expect(help.options).toContainEqual(expect.objectContaining({ flags: "--output <format>" }));
  },
  NPM_LAUNCH_TIMEOUT,
);

test("[CLE-004] dist/cli.js nosuchcommand exits 2 with a usage error", () => {
  const result = spawnSync(process.execPath, ["dist/cli.js", "nosuchcommand"], { cwd: root, encoding: "utf8", env: plainEnv });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Unknown command.");
  expect(result.stderr).not.toContain("nosuchcommand");
  expect(result.stderr).toContain("Usage: deriv");
});

test("[MKT-001] dist/cli.js market ticks with no symbol exits 2 with a usage error", () => {
  const result = spawnSync(process.execPath, ["dist/cli.js", "market", "ticks", "--output", "json"], {
    cwd: root,
    encoding: "utf8",
    env: plainEnv,
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "usage_error", exitCode: 2 } });
});

test("[AUTO-003] dist/cli.js auto start with no --duration exits 2 with a usage error", () => {
  const result = spawnSync(process.execPath, ["dist/cli.js", "auto", "start", "martingale", "R_100", "--type", "CALL"], {
    cwd: root,
    encoding: "utf8",
    env: plainEnv,
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("This contract type needs --duration.");
});

function derivStatus(...args: string[]): { status: number | null; stderr: string } {
  return derivWithInput("", ...args);
}

function derivWithInput(input: string, ...args: string[]): { status: number | null; stderr: string } {
  try {
    execFileSync("npx", ["--no-install", "deriv", ...args], { cwd: copy, env: npxEnv, encoding: "utf8", stdio: "pipe", input });
    return { status: 0, stderr: "" };
  } catch (error) {
    const { status, stderr } = error as { status: number | null; stderr: string };
    return { status, stderr };
  }
}

test(
  "[GAPI-003] deriv api ws with a buy payload exits 2 and names deriv trade buy",
  () => {
    const result = derivStatus("api", "ws", '{"buy":"x","price":10}');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("deriv trade buy");
  },
  NPM_LAUNCH_TIMEOUT,
);

test(
  "[GAPI-004] deriv api ws with an invalid proposal exits 2",
  () => {
    expect(derivStatus("api", "ws", '{"proposal":1,"amount":"ten"}').status).toBe(2);
  },
  NPM_LAUNCH_TIMEOUT,
);

test(
  "[GAPI-014] deriv api ws - reads the payload from stdin and checks it before sending",
  () => {
    const result = derivWithInput('{"proposal":1,"amount":"ten"}', "api", "ws", "-", "--output", "json");
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: {
        message: "The payload is missing the fields `contract_type`, `currency` and `underlying_symbol`.",
        hint: "Run `deriv schema proposal` to see its fields.",
      },
    });
  },
  NPM_LAUNCH_TIMEOUT,
);

test(
  "[GAPI-014] deriv api ws with an unreadable @file exits 2 without naming it",
  () => {
    const result = derivStatus("api", "ws", "@/nonexistent/pat_SECRET.json", "--output", "json");
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { message: "Can't read the payload file.", exitCode: 2 } });
    expect(result.stderr).not.toContain("pat_SECRET");
  },
  NPM_LAUNCH_TIMEOUT,
);

test("[CLE-005] ends quietly when the reader closes stdout early", async () => {
  const child = spawn(process.execPath, ["dist/cli.js", "--help", "--output", "table"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.destroy();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  expect(stderr).toBe("");
  expect(code).toBe(0);
});

test("[CLE-006] Package name: the package is @deriv-com/trading-cli, keeps the deriv bin and points at the public repository", () => {
  const named = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    name: string;
    version: string;
    bin: Record<string, string>;
    repository: { type: string; url: string };
    homepage: string;
    bugs: string;
    files: string[];
  };
  expect(named.name).toBe("@deriv-com/trading-cli");
  expect(named.version).toMatch(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
  expect(named.bin).toHaveProperty("deriv");
  expect(named.repository).toEqual({ type: "git", url: "git+https://github.com/deriv-com/deriv-trading-cli.git" });
  expect(named.homepage).toBe("https://github.com/deriv-com/deriv-trading-cli#readme");
  expect(named.bugs).toBe("https://github.com/deriv-com/deriv-trading-cli/issues");
  expect(named.files).toEqual(["dist", "schemas", "npm-shrinkwrap.json"]);
});

test("[CLE-006] Lock file: the lock file carries the same name and version, and the keychain service stays deriv-trading-cli", () => {
  const lock = JSON.parse(readFileSync(new URL("../npm-shrinkwrap.json", import.meta.url), "utf8")) as {
    name: string;
    version: string;
    packages: Record<string, { name?: string; version?: string }>;
  };
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(lock.name).toBe("@deriv-com/trading-cli");
  expect(lock.packages[""]?.name).toBe("@deriv-com/trading-cli");
  expect(lock.version).toBe(version);
  expect(lock.packages[""]?.version).toBe(version);
  expect(readFileSync(new URL("../src/keychain.ts", import.meta.url), "utf8")).toContain('const SERVICE = "deriv-trading-cli";');
});

test(
  "[SCH-008] the packed package holds the schema copy",
  () => {
    expect(packedPaths()).toEqual(
      expect.arrayContaining([
        "schemas/confirmed.json",
        "schemas/deriv-api-v2/release.json",
        "schemas/deriv-api-v2/rest-api-openapi.json",
        "schemas/deriv-api-v2/time_request.schema.json",
      ]),
    );
  },
  NPM_LAUNCH_TIMEOUT,
);

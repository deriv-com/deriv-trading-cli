import { describe, inject, test } from "vitest";
import { check, checkExit, commandLabel, lastErrorRecord, parseJsonRecord } from "../support/check.js";
import { runCli } from "../support/cli.js";
import { timeoutFor } from "./preconditions.js";

const configHome = inject("configHome");
const signInFailure = inject("signInFailure");
const run = (args: string[]) => runCli(args, { configHome });

describe.skipIf(signInFailure !== null)("signed-in sign-out", () => {
  test(
    "[AUTH-011] Logout then status",
    async () => {
      const logoutArgs = ["auth", "logout", "--output", "json"];
      const logoutLabel = commandLabel(logoutArgs);
      const logout = await run(logoutArgs);
      checkExit(logoutLabel, logout, 0);
      check(logoutLabel, "signedIn is false", parseJsonRecord(logoutLabel, logout.stdout).signedIn === false);
      const args = ["auth", "status", "--output", "json"];
      const label = commandLabel(args);
      const result = await run(args);
      checkExit(label, result, 3);
      const error = lastErrorRecord(result.stderr);
      check(
        label,
        "stderr says Not signed in",
        error !== undefined && typeof error.message === "string" && error.message.startsWith("Not signed in"),
      );
    },
    timeoutFor(2),
  );
});

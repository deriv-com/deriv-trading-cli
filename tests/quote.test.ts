import { afterEach, describe, expect, test } from "vitest";
import { cli } from "./support/cli.js";
import { replyWith, startStub, withReqId, type StubHandler, type WsStub } from "./support/ws-stub.js";

let stub: WsStub | undefined;

async function serve(handler: StubHandler): Promise<WsStub> {
  stub = await startStub(handler);
  return stub;
}

afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

async function quote(args: string[], handler: StubHandler = replyWith("proposal.json")) {
  const server = await serve(handler);
  const result = await cli(["quote", "R_100", ...args], server.url);
  return { ...result, server, sent: JSON.parse(server.requests[0] ?? "null") as Record<string, unknown> | null };
}

describe("deriv quote request", () => {
  test("[QTE-001] sends a rise/fall proposal with the defaults and no optional fields", async () => {
    const result = await quote(["--type", "CALL", "--duration", "5t", "--amount", "10"]);
    expect(result.code).toBe(0);
    expect(result.sent).toEqual({
      proposal: 1,
      underlying_symbol: "R_100",
      contract_type: "CALL",
      duration: 5,
      duration_unit: "t",
      amount: 10,
      basis: "stake",
      currency: "USD",
      req_id: 1,
    });
  });

  test("[QTE-001] sends the multiplier and currency and no duration when none is given", async () => {
    const result = await quote(["--type", "MULTUP", "--amount", "10", "--multiplier", "100", "--basis", "stake", "--currency", "EUR"]);
    expect(result.code).toBe(0);
    expect(result.sent).toMatchObject({ contract_type: "MULTUP", multiplier: 100, currency: "EUR", basis: "stake" });
    expect(result.sent).not.toHaveProperty("duration");
    expect(result.sent).not.toHaveProperty("duration_unit");
  });

  test("[QTE-001] sends the barriers as the strings given", async () => {
    const result = await quote(["--type", "EXPIRYRANGE", "--duration", "1m", "--amount", "10", "--barrier", "+0.50", "--barrier2", "-0.50"]);
    expect(result.code).toBe(0);
    expect(result.sent).toMatchObject({ barrier: "+0.50", barrier2: "-0.50", duration: 1, duration_unit: "m" });
  });

  test("[QTE-001] reports an API error for a missing field and exits 1", async () => {
    const result = await quote(["--type", "CALL", "--amount", "10", "--output", "table"], replyWith("error-invalid-symbol.json"));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Error: Symbol R_999 invalid. (InvalidSymbol)\n");
  });

  test("[QTE-001] writes the proposal as one record with exact prices", async () => {
    const result = await quote(["--type", "CALL", "--duration", "5t", "--amount", "10", "--output", "json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"ask_price": 10.00');
    expect(result.stdout).toContain('"payout": 19.55');
    expect(JSON.parse(result.stdout)).toMatchObject({ ask_price: 10, payout: 19.55 });
  });
});

describe("deriv quote API errors", () => {
  test("[PAPI-003] Unknown symbol in a quote", async () => {
    const server = await serve(replyWith("error-invalid-symbol.json"));
    const argv = ["quote", "R_999", "--type", "CALL", "--duration", "5t", "--amount", "10", "--output", "json"];
    const result = await cli(argv, server.url);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.endsWith("\n")).toBe(true);
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "api_error", message: "Symbol R_999 invalid.", exitCode: 1, apiCode: "InvalidSymbol" },
    });
  });
});

describe("deriv quote rejected contract options", () => {
  const hint = "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.";
  const fooArgs = ["--type", "FOO", "--amount", "10", "--duration", "5t"];

  test("[CLX-004] [PAPI-003] Unknown contract type on a quote: the error points to deriv market contracts", async () => {
    const result = await quote([...fooArgs, "--output", "table"], replyWith("error-contract-validation.json"));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`Error: Invalid contract type. (ContractBuyValidationError)\n${hint}\n`);
  });

  test("[CLX-004] [PAPI-003] JSON shape: hint is the last key in json and ndjson", async () => {
    for (const format of ["json", "ndjson"]) {
      await stub?.close();
      const result = await quote([...fooArgs, "--output", format], replyWith("error-contract-validation.json"));
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        `{"error":{"code":"api_error","message":"Invalid contract type.","exitCode":1,"apiCode":"ContractBuyValidationError","hint":"${hint}"}}\n`,
      );
    }
  });

  test("[CLX-004] The hint doesn't repeat the input", async () => {
    const result = await quote([...fooArgs, "--output", "table"], replyWith("error-contract-validation.json"));
    const after = result.stderr.slice(result.stderr.indexOf("Invalid contract type."));
    expect(after).not.toContain("R_100");
    expect(after).not.toContain("FOO");
    expect(after).toContain("<symbol>");
  });

  test("[CLX-004] Other API errors get no hint: InvalidSymbol on a quote", async () => {
    const result = await quote(["--type", "CALL", "--amount", "10", "--duration", "5t", "--output", "json"], replyWith("error-invalid-symbol.json"));
    expect(result.code).toBe(1);
    const { error } = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(error).not.toHaveProperty("hint");
    expect(error.apiCode).toBe("InvalidSymbol");
  });
});

describe("deriv quote growth rate", () => {
  test("[QGR-002] sends --growth-rate as growth_rate with the digits typed", async () => {
    const result = await quote(["--type", "ACCU", "--amount", "1", "--growth-rate", "0.01"]);
    expect(result.code).toBe(0);
    expect(result.server.requests[0]).toContain('"growth_rate":0.01');
    expect(result.sent).toMatchObject({ contract_type: "ACCU", amount: 1, growth_rate: 0.01 });

    await stub?.close();
    const trailing = await quote(["--type", "ACCU", "--amount", "1", "--growth-rate", "0.010"]);
    expect(trailing.server.requests[0]).toContain('"growth_rate":0.010');
    expect(trailing.code).toBe(0);
    expect(trailing.sent).toMatchObject({ contract_type: "ACCU", amount: 1 });
  });

  test("[QGR-002] sends no growth_rate when --growth-rate is not given", async () => {
    const result = await quote(["--type", "CALL", "--duration", "5t", "--amount", "10"]);
    expect(result.code).toBe(0);
    expect(result.sent).not.toHaveProperty("growth_rate");
  });

  test("[QGR-003] a bad --growth-rate is a usage error that names the option and opens no connection", async () => {
    const result = await quote(["--type", "ACCU", "--amount", "1", "--growth-rate", "1e-2", "--output", "table"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--growth-rate");
    expect(result.server.connections).toBe(0);
  });

  test("[QGR-004] sends an Accumulators quote with no --growth-rate and shows the API's error", async () => {
    const missing =
      '{"echo_req":{"proposal":1},"error":{"code":"MissingRequiredContractParams","message":"Missing required contract parameters (growth_rate)."},"msg_type":"proposal"}';
    const result = await quote(["--type", "ACCU", "--amount", "1", "--output", "table"], (request, socket) =>
      socket.send(withReqId(missing, request)),
    );
    expect(result.sent).toMatchObject({ contract_type: "ACCU", amount: 1 });
    expect(result.sent).not.toHaveProperty("growth_rate");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Error: Missing required contract parameters (growth_rate). (MissingRequiredContractParams)\n");
  });
});

describe("deriv quote option checks", () => {
  const cases: [string, string[], string][] = [
    ["missing --amount", ["--type", "CALL", "--duration", "5t"], "--amount"],
    ["missing --type", ["--duration", "5t", "--amount", "10"], "--type"],
    ["--duration 5x", ["--type", "CALL", "--duration", "5x", "--amount", "10"], "--duration"],
    ["--duration 0t", ["--type", "CALL", "--duration", "0t", "--amount", "10"], "--duration"],
    ["--amount 1e3", ["--type", "CALL", "--duration", "5t", "--amount", "1e3"], "--amount"],
    ["--amount -5", ["--type", "CALL", "--duration", "5t", "--amount", "-5"], "--amount"],
    ["--multiplier 1.", ["--type", "MULTUP", "--amount", "10", "--multiplier", "1."], "--multiplier"],
    ["--amount 010", ["--type", "CALL", "--duration", "5t", "--amount", "010"], "--amount"],
    ["--amount 007", ["--type", "CALL", "--duration", "5t", "--amount", "007"], "--amount"],
    ["--amount 00.5", ["--type", "CALL", "--duration", "5t", "--amount", "00.5"], "--amount"],
    ["--multiplier 0100", ["--type", "MULTUP", "--amount", "10", "--multiplier", "0100"], "--multiplier"],
    ["--basis both", ["--type", "CALL", "--duration", "5t", "--amount", "10", "--basis", "both"], "--basis"],
  ];

  for (const [name, args, option] of cases) {
    test(`[QTE-002] ${name} is a usage error that names the option and opens no connection`, async () => {
      const result = await quote([...args, "--output", "table"]);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(option);
      expect(result.server.connections).toBe(0);
    });
  }

  test("[QTE-002] a bad duration names the units", async () => {
    const result = await quote(["--type", "CALL", "--duration", "5x", "--amount", "10", "--output", "table"]);
    expect(result.stderr).toMatch(/\bt\b.*\bs\b.*\bm\b.*\bh\b.*\bd\b/);
  });

  test("[STK-003] --basis payout is refused before connecting while --basis stake succeeds", async () => {
    const refused = await quote(["--type", "CALL", "--duration", "5t", "--amount", "10", "--basis", "payout", "--output", "table"]);
    expect(refused.code).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("--basis");
    expect(refused.stderr).toContain("Allowed choices are stake.");
    expect(refused.server.connections).toBe(0);

    await stub?.close();
    const accepted = await quote(["--type", "CALL", "--duration", "5t", "--amount", "10", "--basis", "stake"]);
    expect(accepted.code).toBe(0);
    expect(accepted.sent).toMatchObject({ basis: "stake" });
  });
});

describe("deriv quote exact amounts", () => {
  test("[QTE-003] sends the amount and multiplier with the digits typed", async () => {
    const result = await quote(["--type", "CALL", "--duration", "5t", "--amount", "10.10000000000000000001"]);
    expect(result.code).toBe(0);
    expect(result.server.requests[0]).toContain('"amount":10.10000000000000000001');

    await stub?.close();
    const multiplier = await quote(["--type", "MULTUP", "--amount", "10.50", "--multiplier", "100.0"]);
    expect(multiplier.server.requests[0]).toContain('"amount":10.50');
    expect(multiplier.server.requests[0]).toContain('"multiplier":100.0');
  });
});

describe("deriv quote help", () => {
  test("[TRD-002] [QGR-001] lists the same options, in the same order, after sharing them with deriv trade buy", async () => {
    const result = await cli(["quote", "--help", "--output", "json"], "ws://127.0.0.1:1");
    expect(result.code).toBe(0);
    const help = JSON.parse(result.stdout) as { options: { flags: string; description: string }[] };
    expect(help.options.map((option) => option.flags)).toEqual([
      "--type <type>",
      "--amount <amount>",
      "--duration <duration>",
      "--basis <basis>",
      "--currency <currency>",
      "--barrier <barrier>",
      "--barrier2 <barrier>",
      "--multiplier <multiplier>",
      "--growth-rate <rate>",
      "-h, --help",
    ]);
  });

  test("[QGR-001] describes --growth-rate as deriv trade buy does", async () => {
    const descriptionOf = async (command: string[]) => {
      const result = await cli([...command, "--help", "--output", "json"], "ws://127.0.0.1:1");
      const help = JSON.parse(result.stdout) as { options: { flags: string; description: string }[] };
      return help.options.find((option) => option.flags === "--growth-rate <rate>")?.description;
    };
    expect(await descriptionOf(["quote"])).toBe("Growth rate for Accumulators, such as 0.01.");
    expect(await descriptionOf(["trade", "buy"])).toBe("Growth rate for Accumulators, such as 0.01.");
  });
});

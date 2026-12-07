import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { CliError } from "../src/errors.js";
import { isRawNumber, rawNumber } from "../src/raw-json.js";
import {
  buildStrategyParams,
  checkParamSources,
  checkStrategyParams,
  parseParamOption,
  parseParamsJson,
  type ParamEntry,
} from "../src/strategy-params.js";

interface Strategy {
  strategy_id: string;
  parameters: Record<string, unknown>;
}

const strategies = (
  JSON.parse(readFileSync(new URL("./fixtures/auto-strategies.json", import.meta.url), "utf8")) as {
    auto_list_strategies: { strategies: Strategy[] };
  }
).auto_list_strategies.strategies;
const schemaOf = (id: string) => structuredClone(strategies.find((strategy) => strategy.strategy_id === id)?.parameters ?? {});
const HINT = (id: string) => `Run \`deriv auto strategies ${id}\` to see its parameters.`;

function caught(run: () => unknown): CliError {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("Expected a CliError.");
}

function paramList(...values: string[]): ParamEntry[] {
  return values.reduce<ParamEntry[]>((list, value) => parseParamOption(value, list), []);
}

describe("parseParamOption and parseParamsJson", () => {
  const NAME_VALUE = "Enter each parameter as name=value, such as initial_stake=10.00.";

  test.each([["initial_stake"], ["=5"], ["a b=1"], ["x".repeat(65) + "=1"]])("[AUTO-003] %j isn't name=value", (value) => {
    const error = caught(() => parseParamOption(value));
    expect([error.exitCode, error.message]).toEqual([2, NAME_VALUE]);
  });

  test("[AUTO-003] a repeated name is refused without naming it", () => {
    const error = caught(() => paramList("stop_loss=5", "stop_loss=6"));
    expect([error.exitCode, error.message]).toEqual([2, "Give each parameter once."]);
    expect(error.message).not.toContain("stop_loss");
  });

  test("[AUTO-003] a value keeps everything after the first =", () => {
    expect(paramList("a=1=2", "b=")).toEqual([
      ["a", "1=2"],
      ["b", ""],
    ]);
  });

  test("[AUTO-003] a second --params is refused, so no parameter is silently dropped", () => {
    const error = caught(() => parseParamsJson('{"take_profit":"20"}', { stop_loss: "50.00" }));
    expect([error.exitCode, error.message]).toEqual([2, "Give --params once; put all the parameters in one JSON object, or use --param for each."]);
    expect(parseParamsJson('{"take_profit":"20"}')).toEqual({ take_profit: "20" });
  });

  test("[AUTO-003] --params must be valid JSON and an object, and the messages hold none of it", () => {
    const notJson = caught(() => parseParamsJson("x-SECRET"));
    expect([notJson.exitCode, notJson.message]).toEqual([2, "--params isn't valid JSON."]);
    const notObject = caught(() => parseParamsJson("[1]"));
    expect([notObject.exitCode, notObject.message]).toEqual([2, `--params must be a JSON object, such as '{"initial_stake":"10.00"}'.`]);
  });

  test("[AUTO-003] --params keeps the digits of its numbers", () => {
    const parsed = parseParamsJson('{"multiplier":2.50,"stop_loss":"5"}');
    expect(JSON.stringify(parsed)).toBe('{"multiplier":2.50,"stop_loss":"5"}');
  });
});

describe("checkParamSources", () => {
  test("[AUTO-003] a name in --param and --params is refused", () => {
    const error = caught(() => checkParamSources({ params: parseParamsJson('{"stop_loss":"9"}'), paramList: paramList("stop_loss=5") }));
    expect([error.exitCode, error.message]).toEqual([2, "Give each parameter once, with --param or in --params."]);
  });

  test("[AUTO-003] --amount with an initial_stake parameter is refused", () => {
    for (const sources of [{ paramList: paramList("initial_stake=1") }, { params: parseParamsJson('{"initial_stake":"1"}') }]) {
      const error = caught(() => checkParamSources({ ...sources, amount: rawNumber("1") }));
      expect([error.exitCode, error.message]).toEqual([2, "Give the initial stake with --amount or initial_stake, not both."]);
    }
  });
});

describe("buildStrategyParams", () => {
  test("[AUTO-004] merges --params, then --param, then --amount as initial_stake, typed by the schema", () => {
    const { send, plain } = buildStrategyParams(
      schemaOf("martingale"),
      {
        params: parseParamsJson('{"take_profit":"5"}'),
        paramList: paramList("multiplier=2.50", "stop_loss=5", "max_contracts=3"),
        amount: rawNumber("1.50"),
      },
      "martingale",
    );
    expect(Object.keys(send)).toEqual(["take_profit", "multiplier", "stop_loss", "max_contracts", "initial_stake"]);
    expect(JSON.stringify(send)).toBe('{"take_profit":"5","multiplier":2.50,"stop_loss":"5","max_contracts":3,"initial_stake":"1.50"}');
    expect(isRawNumber(send.multiplier)).toBe(true);
    expect(plain).toEqual({ take_profit: "5", multiplier: 2.5, stop_loss: "5", max_contracts: 3, initial_stake: "1.50" });
  });

  test("[AUTO-004] --amount for a strategy with no initial_stake is refused", () => {
    const schema = { type: "object", properties: { unit: { type: "string" } } };
    const error = caught(() => buildStrategyParams(schema, { amount: rawNumber("1") }, "flat"));
    expect([error.exitCode, error.message]).toEqual([2, "This strategy takes no initial_stake, so leave out --amount."]);
  });

  test("[AUTO-004] --amount follows the schema's type for initial_stake", () => {
    const schema = { type: "object", properties: { initial_stake: { type: "number" } } };
    const { send } = buildStrategyParams(schema, { amount: rawNumber("1.50") });
    expect(JSON.stringify(send)).toBe('{"initial_stake":1.50}');
  });

  test("[AUTO-004] each --param is typed by the schema, and a value of the wrong type gets the field message", () => {
    const schema = {
      type: "object",
      properties: {
        n: { type: "number" },
        i: { type: "integer" },
        b: { type: "boolean" },
        s: { type: "string" },
        list: { type: "array" },
        any: {},
      },
    };
    const { send } = buildStrategyParams(schema, { paramList: paramList("n=-1.5e2", "i=7", "b=false", "s=007") });
    expect(JSON.stringify(send)).toBe('{"n":-1.5e2,"i":7,"b":false,"s":"007"}');
    const cases: [string, string][] = [
      ["n=abc", "`/n` must be a number."],
      ["n=0x10", "`/n` must be a number."],
      ["i=1.5", "`/i` must be an integer."],
      ["b=yes", "`/b` must be true or false."],
      ["list=1", "Give `list` in --params."],
      ["any=1", "Give `any` in --params."],
    ];
    for (const [value, message] of cases) {
      const error = caught(() => buildStrategyParams(schema, { paramList: paramList(value) }, "s1"));
      expect([error.exitCode, error.message, error.hint], value).toEqual([2, message, HINT("s1")]);
    }
  });

  test("[AUTO-004] a --param the schema doesn't declare is kept as text for the schema check", () => {
    const { send } = buildStrategyParams(schemaOf("martingale"), { paramList: paramList("colour=red") });
    expect(send).toEqual({ colour: "red" });
  });
});

describe("checkStrategyParams", () => {
  const check = (id: string, plain: Record<string, unknown>, schema: unknown = schemaOf(id)) => caught(() => checkStrategyParams(schema, plain, id));

  test("[AUTO-004] valid parameters pass", () => {
    expect(() =>
      checkStrategyParams(schemaOf("martingale"), { initial_stake: "1", take_profit: "5", stop_loss: "5", multiplier: 2.5 }, "martingale"),
    ).not.toThrow();
  });

  test("[AUTO-004] every missing required parameter is named in schema order", () => {
    const error = check("dalembert", { initial_stake: "1" });
    expect([error.exitCode, error.message, error.hint]).toEqual([
      2,
      "The strategy needs the parameters `unit`, `take_profit` and `stop_loss`.",
      HINT("dalembert"),
    ]);
    expect(check("dalembert", { initial_stake: "1", unit: "1", take_profit: "5" }).message).toBe("The strategy needs the parameter `stop_loss`.");
  });

  test("[AUTO-004] a parameter of the wrong type names the parameter and the rule", () => {
    const error = check("martingale", { initial_stake: 1, take_profit: "5", stop_loss: "5" });
    expect([error.exitCode, error.message, error.hint]).toEqual([2, "`/initial_stake` must be a string.", HINT("martingale")]);
    expect(check("martingale", { initial_stake: "1", take_profit: "5", stop_loss: "5", multiplier: 11 }).message).toBe(
      "`/multiplier` must be at most 10.",
    );
  });

  test("[AUTO-004] an unknown parameter isn't named", () => {
    const error = check("martingale", { initial_stake: "1", take_profit: "5", stop_loss: "5", colour: "red" });
    expect([error.exitCode, error.message, error.hint]).toEqual([2, "One of the parameters isn't one this strategy takes.", HINT("martingale")]);
  });

  test("[AUTO-004] a schema the CLI can't compile, or that isn't an object, exits 1 and starts nothing", () => {
    for (const schema of [{ type: "object", properties: { x: { type: "nope" } } }, [], "x", null]) {
      const error = check("bad", {}, schema);
      expect([error.exitCode, error.message], JSON.stringify(schema)).toEqual([
        1,
        "The Deriv API sent a strategy the CLI can't check, so nothing was started.",
      ]);
    }
  });
});

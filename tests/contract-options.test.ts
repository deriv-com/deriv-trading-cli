import { describe, expect, test } from "vitest";
import { CONTRACTS_HINT, sellsAtMarketPrice, withContractsHint } from "../src/contract-options.js";
import { CliError } from "../src/errors.js";
import { ExitCode } from "../src/exit-codes.js";

describe("sellsAtMarketPrice", () => {
  test.each(["MULTUP", "MULTDOWN", "ACCU"])("[TRD-016] %s sells at the market price", (type) => {
    expect(sellsAtMarketPrice(type)).toBe(true);
  });

  test.each(["CALL", "PUT", "ONETOUCH", "TURBOSLONG", "TURBOSSHORT", "VANILLALONGCALL", "VANILLALONGPUT", ""])(
    "[TRD-016] %j doesn't sell at the market price",
    (type) => {
      expect(sellsAtMarketPrice(type)).toBe(false);
    },
  );
});

describe("withContractsHint", () => {
  test("[CLX-004] adds the deriv market contracts hint to a ContractBuyValidationError", () => {
    const error = new CliError(ExitCode.Unexpected, "Invalid contract type.", { code: "api_error", apiCode: "ContractBuyValidationError" });
    const hinted = withContractsHint(error);
    expect(hinted).toBeInstanceOf(CliError);
    expect(hinted).toMatchObject({
      exitCode: 1,
      message: "Invalid contract type.",
      code: "api_error",
      apiCode: "ContractBuyValidationError",
      hint: "Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.",
    });
  });

  test("[CLX-004] leaves other API errors and non-API errors unchanged", () => {
    const other = new CliError(ExitCode.Unexpected, "Symbol R_999 invalid.", { code: "api_error", apiCode: "InvalidSymbol" });
    expect(withContractsHint(other)).toBe(other);
    const notApi = new CliError(ExitCode.Unexpected, "Something broke.", { apiCode: "ContractBuyValidationError" });
    expect(withContractsHint(notApi)).toBe(notApi);
    const plain = new Error("boom");
    expect(withContractsHint(plain)).toBe(plain);
  });

  test("[CLX-004] the hint holds no user input", () => {
    expect(CONTRACTS_HINT).toBe("Run `deriv market contracts <symbol>` to see the contract types and options for a symbol.");
    expect(CONTRACTS_HINT).toContain("<symbol>");
  });
});

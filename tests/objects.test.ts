import { describe, expect, test } from "vitest";
import { isPlainObject } from "../src/objects.js";
import { rawNumber } from "../src/raw-json.js";

describe("isPlainObject", () => {
  test("[ACCT-006] is true only for a non-null, non-array object", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ account: "DOT1" })).toBe(true);
    for (const value of [null, undefined, [], [{}], "DOT1", 5, true]) expect(isPlainObject(value), JSON.stringify(value)).toBe(false);
  });

  test("[PAPI-002] is false for a number kept as its source text", () => {
    expect(isPlainObject(rawNumber("1234.50"))).toBe(false);
  });
});

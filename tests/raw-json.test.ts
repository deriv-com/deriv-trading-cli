import { describe, expect, test } from "vitest";
import { writeData, type OutputFormat, type Row } from "../src/output.js";
import { parseReply, rawNumber } from "../src/raw-json.js";

function render(data: Row | Row[], format: OutputFormat): string {
  let out = "";
  writeData(data, format, { write: (text: string) => (out += text) });
  return out;
}

describe("exact numbers", () => {
  const reply = parseReply('{"q":1234.50,"b":10000.00000000000000000001,"e":1730000000}') as Row;

  test("[PAPI-002] keeps trailing zeros and every digit in every format", () => {
    for (const format of ["table", "json", "ndjson"] as const) {
      const out = render(reply, format);
      expect(out).toContain("1234.50");
      expect(out).toContain("10000.00000000000000000001");
      expect(out).toContain("1730000000");
      expect(out).not.toMatch(/1234\.5(?!0)/);
    }
  });

  test("[PAPI-002] keeps numbers as JSON numbers in json and ndjson", () => {
    for (const format of ["json", "ndjson"] as const) {
      const out = render(reply, format);
      expect(out).toMatch(/"q": ?1234\.50\b/);
      expect(typeof JSON.parse(out).q).toBe("number");
    }
  });

  test("[PAPI-002] keeps exact numbers inside nested lists and objects", () => {
    const nested = parseReply('{"prices":[1.10,2.20],"tick":{"quote":3.30}}') as Row;
    expect(render(nested, "ndjson")).toBe('{"prices":[1.10,2.20],"tick":{"quote":3.30}}\n');
  });

  test("[PAPI-002] rawNumber writes the digits it was given", () => {
    expect(JSON.stringify({ amount: rawNumber("10.10000000000000000001") })).toBe('{"amount":10.10000000000000000001}');
  });
});

describe("nested values in a table", () => {
  test("[PAPI-002] joins a list of strings with a comma", () => {
    expect(render({ days: ["Mon", "Tue"] }, "table")).toBe("days  Mon, Tue\n");
  });

  test("[PAPI-002] writes a nested object as compact JSON and keeps its structure in json", () => {
    const row = parseReply('{"times":{"open":["00:00:00"],"price":1.50}}') as Row;
    expect(render(row, "table")).toBe('times  {"open":["00:00:00"],"price":1.50}\n');
    expect(JSON.parse(render(row, "json"))).toEqual({ times: { open: ["00:00:00"], price: 1.5 } });
  });
});

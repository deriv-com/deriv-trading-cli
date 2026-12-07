function readLiteral(source: string, start: number): string | undefined {
  const quote = source[start];
  let value = "";
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index] as string;
    if (char === quote) return value;
    if (char === "\\") {
      index += 1;
      value += source[index] ?? "";
      continue;
    }
    if (quote === "`" && char === "$" && source[index + 1] === "{") return undefined;
    if (char === "\n" && quote !== "`") return undefined;
    value += char;
  }
  return undefined;
}

/** The titles of the `test(...)` and `it(...)` calls in `source`; a title that isn't a plain string literal, or a test made by `skipIf`, `each` and the like, is `undefined`. */
export function testTitles(source: string): (string | undefined)[] {
  const titles: (string | undefined)[] = [];
  const call = /(?<![.\w])(?:test|it)((?:\s*\.\s*\w+)*)\s*\(\s*/g;
  const plain = new Set(["sequential", "concurrent", "skip", "only", "fails", "todo"]);
  for (let match = call.exec(source); match; match = call.exec(source)) {
    const members = (match[1] ?? "")
      .split(".")
      .map((member) => member.trim())
      .filter((member) => member !== "");
    const start = match.index + match[0].length;
    const literal = members.every((member) => plain.has(member)) && `"'\``.includes(source[start] ?? "");
    titles.push(literal ? readLiteral(source, start) : undefined);
  }
  return titles;
}

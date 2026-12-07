/** `text` with its layout removed: whitespace runs become one space, and none stays next to a bracket, comma or semicolon; string literals are flattened too, so `"a, b"` and `"a,b"` compare equal. */
export const flat = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .replace(/ ?([()[\]{},;]) ?/g, "$1")
    .replace(/,([)\]}])/g, "$1");

/** The index of the call `test("title", ...)` in `source` however its arguments are wrapped; throws when there is none. */
export const testStart = (source: string, title: string): number => {
  const escape = (text: string) => text.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&");
  const single = `'${title.replace(/[\\']/g, "\\$&")}'`;
  const start = source.search(new RegExp(`(?<![.\\w])test\\(\\s*(?:${escape(JSON.stringify(title))}|${escape(single)})`));
  if (start === -1) throw new Error(`no test titled ${title}`);
  return start;
};

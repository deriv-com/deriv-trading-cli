const UNSAFE = /[\p{Cc}\p{Cf}]/u;
const UNSAFE_ALL = /[\p{Cc}\p{Cf}]/gu;
const ESCAPED_CHARS =
  /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}]/gu;

/** Whether `text` holds a C0 or C1 control character, which could move the cursor, or a format character, which could reorder the line. */
export function hasUnsafe(text: string): boolean {
  return UNSAFE.test(text);
}

const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const hex4 = (unit: number) => `\\u${unit.toString(16).padStart(4, "0")}`;

function escapeMatches(text: string, pattern: RegExp): string {
  return text.replace(pattern, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0xffff ? hex4(code) : hex4(char.charCodeAt(0)) + hex4(char.charCodeAt(1));
  });
}

/** JSON `text` with each U+007F, C1 control, format, line and paragraph separator character and each letter of a right-to-left script written as `\uXXXX`, two UTF-16 escapes outside the BMP; backslashes stay as they are. */
export function escapeUnsafe(text: string): string {
  return escapeMatches(text, ESCAPED_CHARS);
}

/** `text` with each C0 and C1 control, format, line and paragraph separator character written as `\uXXXX`; letters of every script stay as they are. */
export function escapeControls(text: string): string {
  return escapeMatches(text, CONTROL_CHARS);
}

/** `text` without its control and format characters. */
export function stripUnsafe(text: string): string {
  return text.replace(UNSAFE_ALL, "");
}

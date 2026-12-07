import { expect, test } from "vitest";
import { browserCommand } from "../src/browser.js";

test("[AUTH-006] opens the URL with the platform's browser command, as its own argument", () => {
  const url = "https://staging-auth.deriv.com/oauth2/auth?a=1&b=2";
  expect(browserCommand("darwin", url)).toEqual({ command: "open", args: [url] });
  expect(browserCommand("win32", url)).toEqual({ command: "rundll32", args: ["url.dll,FileProtocolHandler", url] });
  expect(browserCommand("linux", url)).toEqual({ command: "xdg-open", args: [url] });
});

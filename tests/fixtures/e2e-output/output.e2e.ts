import { afterAll, expect, test } from "vitest";
import { check } from "../../e2e/support/check.js";

const planted = "planted-reply-7f3a";
const failing = process.env.E2E_OUTPUT_FIXTURE === "fail";

test("planted fixture test", async () => {
  if (!failing) return;
  console.log(planted);
  console.error(planted);
  void Promise.reject(new Error(planted));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect({ reply: planted }, planted).toEqual({ reply: `${planted}-actual` });
});

test("planted check test", () => {
  check("deriv trade buy", "exits 0", !failing);
});

test("planted thrown reply test", () => {
  if (failing) throw new Error(`{"balance":${planted}}`);
});

test("planted timeout test", async () => {
  if (failing) await new Promise((resolve) => setTimeout(resolve, 2_000));
}, 100);

afterAll(() => {
  if (failing) throw new Error(planted);
});

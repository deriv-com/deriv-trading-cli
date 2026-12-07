import { beforeEach, describe, test } from "vitest";
import { check } from "../../e2e/support/check.js";

describe("real", () => {
  let leftoversFailed = true;
  beforeEach(({ skip, task }) => skip(leftoversFailed && task.name !== "first"));

  test("first", () => {
    const leftovers: number | null = 1;
    leftoversFailed = leftovers !== 0;
    check("deriv portfolio", "the contracts earlier runs left open were closed", false);
  });

  test("later", () => undefined);
});

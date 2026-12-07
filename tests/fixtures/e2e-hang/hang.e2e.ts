import { beforeEach, describe, test } from "vitest";

describe("real", () => {
  let leftoversFailed = true;
  beforeEach(({ skip, task }) => skip(leftoversFailed && task.name !== "first"));

  test("first", async () => {
    const leftovers = await new Promise<number>(() => undefined);
    leftoversFailed = leftovers !== 0;
  }, 200);

  test("later", () => undefined);
});

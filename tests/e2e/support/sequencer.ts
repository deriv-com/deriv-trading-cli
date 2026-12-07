import { BaseSequencer, type TestSpecification } from "vitest/node";
import { signedInOrder } from "./suites.js";

/** Runs the signed-in files in `SIGNED_IN_FILES` order. */
export class SignedInSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => signedInOrder(a.moduleId) - signedInOrder(b.moduleId));
  }
}

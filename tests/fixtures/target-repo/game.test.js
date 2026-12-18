import assert from "node:assert/strict";
import { test } from "node:test";
import { totalAmount } from "./src/sort.js";

test("total adds the amounts", () => {
  assert.strictEqual(totalAmount([10, 9]), 19);
});

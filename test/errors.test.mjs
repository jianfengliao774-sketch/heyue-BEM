import test from "node:test";
import assert from "node:assert/strict";
import { safeErrorMessage } from "../src/errors.mjs";

test("safe process errors do not expose RPC credentials or API-key paths", () => {
  const message = safeErrorMessage(
    new Error("request failed at https://user:pass@example.com/pathKEY?apikey=SECRET#fragment")
  );
  assert.equal(message, "request failed at https://example.com");
  for (const secret of ["user", "pass", "pathKEY", "SECRET", "apikey", "fragment"]) {
    assert.equal(message.includes(secret), false);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { assertReceiptConsensus } from "../src/receipt-quorum.mjs";

const hash = `0x${"12".repeat(32)}`;
const receipt = {
  hash,
  blockHash: `0x${"34".repeat(32)}`,
  blockNumber: 100,
  from: "0x0000000000000000000000000000000000000001",
  to: "0x0000000000000000000000000000000000000002",
  status: 1,
  logs: [{
    index: 0,
    address: "0x0000000000000000000000000000000000000002",
    data: "0x00",
    topics: [`0x${"56".repeat(32)}`]
  }]
};

test("receipt quorum requires identical block, status and logs", () => {
  assert.equal(assertReceiptConsensus([receipt, structuredClone(receipt)], hash), receipt);
  const changed = structuredClone(receipt);
  changed.logs[0].data = "0x01";
  assert.throws(() => assertReceiptConsensus([receipt, changed], hash), /receipt mismatch/);
});

test("receipt quorum distinguishes all-missing from provider disagreement", () => {
  assert.equal(assertReceiptConsensus([null, null], hash), null);
  assert.throws(() => assertReceiptConsensus([receipt, null], hash), /disagree whether/);
});

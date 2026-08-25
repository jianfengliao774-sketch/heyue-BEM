import test from "node:test";
import assert from "node:assert/strict";
import { circuitsInterface } from "../src/abi.mjs";
import { ACTIVE_TARGETS, NETLIST, N_IN, N_OUT } from "../src/constants.mjs";
import {
  assertExactBurnDelta,
  assertTapeoutTransaction,
  extractSingleTapedOutEvent
} from "../src/verification.mjs";

const target = ACTIVE_TARGETS[0];
const author = "0x0000000000000000000000000000000000001234";
const txHash = `0x${"34".repeat(32)}`;
const calldata = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);

function eventLog({ circuitId = 7n, eventAuthor = author, gateCount = 10n, nState = 9n } = {}) {
  const encoded = circuitsInterface.encodeEventLog(
    circuitsInterface.getEvent("TapedOut"),
    [circuitId, eventAuthor, gateCount, nState]
  );
  return { address: target.circuits, topics: encoded.topics, data: encoded.data };
}

test("tapeout transaction policy binds sender, target, zero value and full calldata", () => {
  const transaction = { hash: txHash, from: author, to: target.circuits, value: 0n, data: calldata };
  assert.doesNotThrow(() => assertTapeoutTransaction(transaction, target, author));
  assert.throws(() => assertTapeoutTransaction({ ...transaction, value: 1n }, target, author), /nonzero BNB/);
  assert.throws(() => assertTapeoutTransaction({ ...transaction, data: "0x7bd3ac1d" }, target, author), /calldata/);
  assert.throws(
    () => assertTapeoutTransaction({ ...transaction, to: "0x0000000000000000000000000000000000009999" }, target, author),
    /target mismatch/
  );
});

test("verification requires exactly one correctly attributed TapedOut event", () => {
  const receipt = { hash: txHash, logs: [eventLog()] };
  assert.equal(extractSingleTapedOutEvent(receipt, target, author).circuitId, 7n);
  assert.throws(() => extractSingleTapedOutEvent({ ...receipt, logs: [] }, target, author), /found 0/);
  assert.throws(() => extractSingleTapedOutEvent({ ...receipt, logs: [eventLog(), eventLog()] }, target, author), /found 2/);
  assert.throws(
    () => extractSingleTapedOutEvent({ ...receipt, logs: [eventLog({ gateCount: 11n })] }, target, author),
    /metadata mismatch/
  );
});

test("verification accepts only an exact 1 NAND and 9 LATCH balance delta", () => {
  assert.doesNotThrow(() => assertExactBurnDelta({ nandBefore: 13n, nandAfter: 12n, latchBefore: 54n, latchAfter: 45n }));
  assert.throws(
    () => assertExactBurnDelta({ nandBefore: 13n, nandAfter: 11n, latchBefore: 54n, latchAfter: 45n }),
    /Unexpected transistor balance delta/
  );
});

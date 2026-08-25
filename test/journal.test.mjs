import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  ACTIVE_COPY_NUMBER,
  ACTIVE_TARGETS,
  DATA_DIRECTORY_PATH,
  JOURNAL_PATH,
  NETLIST,
  OPERATION_ID
} from "../src/constants.mjs";
import { keccak256 } from "ethers";
import { operationJournalContext } from "../src/execution-plan.mjs";
import {
  assertNoCrossIntentReuse,
  assertNoSiblingOperationConflict,
  assertOperationRecords,
  journalKey,
  legacyJournalKey
} from "../src/journal.mjs";

const wallet = "0x0000000000000000000000000000000000001234";
const target = ACTIVE_TARGETS[0];
const netlistHash = keccak256(NETLIST);
const key = journalKey(wallet, target.circuits, netlistHash, OPERATION_ID, ACTIVE_COPY_NUMBER);
const context = operationJournalContext(wallet, target);
const hashA = `0x${"11".repeat(32)}`;
const hashB = `0x${"22".repeat(32)}`;

function record(phase, extra = {}) {
  return { key, ...context, version: 2, phase, ...extra };
}

test("v2 journal key isolates copies and cannot collide with the legacy key", () => {
  const copy2 = journalKey(wallet, target.circuits, netlistHash, "tapeout-johnson-8bit-copy-2-of-4", 2);
  assert.notEqual(key, copy2);
  assert.notEqual(key, legacyJournalKey(wallet, target.circuits, netlistHash));
  assert.match(key, /^v2:tapeout-johnson-8bit-copy-1-of-4:copy-1:/);
  assert.throws(() => journalKey(wallet, target.circuits, netlistHash, OPERATION_ID), /copy number/);
});

test("one operation can reuse only an exact prepared hash, never create a second hash", () => {
  assert.doesNotThrow(() => assertOperationRecords([
    record("commit_prepared", { commitTxHash: hashA }),
    record("commit_sent", { commitTxHash: hashA }),
    record("commit_mined", { commitTxHash: hashA })
  ], { key, ...context }));
  assert.throws(() => assertOperationRecords([
    record("tapeout_prepared", { tapeoutTxHash: hashA }),
    record("tapeout_failed", { tapeoutTxHash: hashA }),
    record("tapeout_prepared", { tapeoutTxHash: hashB })
  ], { key, ...context }), /multiple tapeout/);
});

test("journal context drift, post-verified records and cross-intent hash reuse fail closed", () => {
  assert.throws(() => assertOperationRecords([
    { ...record("commit_prepared", { commitTxHash: hashA }), copyNumber: 2 }
  ], { key, ...context }), /copyNumber/);
  assert.throws(() => assertOperationRecords([
    record("verified", { tapeoutTxHash: hashA, circuitId: "7" }),
    record("verified", { tapeoutTxHash: hashA, circuitId: "7" })
  ], { key, ...context }), /after terminal/);
  assert.throws(() => assertNoCrossIntentReuse([
    record("commit_prepared", { commitTxHash: hashA }),
    { ...record("commit_sent", { commitTxHash: hashA }), key: "v2:different-intent" }
  ]), /more than one journal intent/);
  assert.throws(() => assertNoSiblingOperationConflict([
    record("verified", { tapeoutTxHash: hashA, circuitId: "7" }),
    {
      ...record("commit_prepared", { commitTxHash: hashB }),
      key: "v2:tapeout-johnson-8bit-copy-2-of-4:copy-2:other"
    }
  ], key, context), /conflicts with the current copy/);

  const copy2Context = {
    ...context,
    operationId: "tapeout-johnson-8bit-copy-2-of-4",
    copyNumber: 2
  };
  const copy2Key = journalKey(
    wallet,
    target.circuits,
    netlistHash,
    copy2Context.operationId,
    copy2Context.copyNumber
  );
  assert.doesNotThrow(() => assertNoSiblingOperationConflict([
    record("verified", { tapeoutTxHash: hashA, circuitId: "7" })
  ], copy2Key, copy2Context));
  assert.throws(() => assertNoSiblingOperationConflict([
    record("tapeout_sent", { tapeoutTxHash: hashA })
  ], copy2Key, copy2Context), /conflicts with the current copy/);
});

test("persistent journal path is outside the repository and anchored in LOCALAPPDATA", () => {
  assert.ok(DATA_DIRECTORY_PATH.startsWith(process.env.LOCALAPPDATA));
  assert.ok(fileURLToPath(JOURNAL_PATH).startsWith(DATA_DIRECTORY_PATH));
  assert.match(fileURLToPath(JOURNAL_PATH), /heyue-BEM[\\/]bsc-56[\\/]tapeout-journal\.jsonl$/);
});

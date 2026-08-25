import test from "node:test";
import assert from "node:assert/strict";
import { circuitsInterface, miningInterface } from "../src/abi.mjs";
import {
  ACTIVE_TARGETS,
  MINING,
  NETLIST,
  N_IN,
  N_OUT,
  TARGETS
} from "../src/constants.mjs";
import {
  CONFIRMATION_PHRASE,
  EXECUTION_PLAN,
  PLAN_DIGEST,
  assertAuthorizedTransactionIntent,
  assertExecutionPlan
} from "../src/execution-plan.mjs";

test("execution plan is hard-locked to only TapeOut copy 1 of 4", () => {
  const target = assertExecutionPlan();
  assert.equal(ACTIVE_TARGETS.length, 1);
  assert.equal(target.key, "tapeout");
  assert.equal(EXECUTION_PLAN.copyNumber, 1);
  assert.equal(EXECUTION_PLAN.totalRequestedCopies, 4);
  assert.equal(EXECUTION_PLAN.authorizedCopiesThisRelease, 1);
  assert.equal(EXECUTION_PLAN.maxSignedTransactionsThisInvocation, 2);
  assert.equal(EXECUTION_PLAN.maxTapeoutTransactionsThisInvocation, 1);
  assert.match(CONFIRMATION_PHRASE, /COPY 1 OF 4/);
  assert.match(CONFIRMATION_PHRASE, /EXACTLY 1 TAPEOUT/);
  assert.match(CONFIRMATION_PHRASE, /BURN 1 NAND 9 LATCH/);
  assert.ok(CONFIRMATION_PHRASE.endsWith(PLAN_DIGEST));
});

test("quantity, duplicate target, Behemoth and arbitrary plan drift fail closed", () => {
  assert.throws(
    () => assertExecutionPlan({ plan: { ...EXECUTION_PLAN, authorizedCopiesThisRelease: 4 } }),
    /authorizedCopiesThisRelease/
  );
  assert.throws(() => assertExecutionPlan({ targets: [TARGETS[0], TARGETS[0]] }), /Exactly one/);
  assert.throws(() => assertExecutionPlan({ targets: [TARGETS[1]] }), /not the locked TapeOut/);
  assert.throws(
    () => assertExecutionPlan({ plan: { ...EXECUTION_PLAN, operationId: "copy-2" } }),
    /operationId/
  );
});

test("transaction authorization accepts only the locked commit and exact tapeout", () => {
  const target = ACTIVE_TARGETS[0];
  const commitment = `0x${"12".repeat(32)}`;
  const commitData = miningInterface.encodeFunctionData("commitDesign", [target.circuits, commitment]);
  assert.equal(
    assertAuthorizedTransactionIntent({ target, to: MINING, data: commitData, value: 0n }),
    "commit"
  );

  const tapeoutData = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);
  assert.equal(
    assertAuthorizedTransactionIntent({ target, to: target.circuits, data: tapeoutData, value: 0n }),
    "tapeout"
  );
  assert.throws(
    () => assertAuthorizedTransactionIntent({ target, to: target.circuits, data: "0x7bd3ac1d", value: 0n }),
    /calldata differs/
  );
  assert.throws(
    () => assertAuthorizedTransactionIntent({ target, to: target.circuits, data: tapeoutData, value: 1n }),
    /zero BNB/
  );
  assert.throws(
    () => assertAuthorizedTransactionIntent({ target: TARGETS[1], to: TARGETS[1].circuits, data: tapeoutData }),
    /not the locked TapeOut/
  );
});

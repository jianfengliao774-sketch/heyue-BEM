import { getAddress, keccak256, toUtf8Bytes } from "ethers";
import { circuitsInterface, miningInterface } from "./abi.mjs";
import {
  ACTIVE_COPY_NUMBER,
  ACTIVE_TARGETS,
  CHAIN_ID,
  MINING,
  NETLIST,
  N_IN,
  N_OUT,
  OPERATION_ID,
  REQUIRED_LATCH,
  REQUIRED_NAND,
  REQUESTED_COPY_COUNT
} from "./constants.mjs";

const EXPECTED_CIRCUITS = "0xb1024b89886B9a34Aa4ff5F31C411D708b20a14C";
const EXPECTED_TRANSISTORS = "0xCC42ba5De07f01B472a5b14cF45aBcCA79Eb8087";
const EXPECTED_NETLIST_HASH = "0x901efda00b84287da959d25c2eee2e1719a16d5faf2b839d1885b4639c5f7107";

const EXPECTED_PLAN = Object.freeze({
  schemaVersion: 2,
  campaignId: "tapeout-johnson-8bit-four-copy-campaign-v1",
  operationId: "tapeout-johnson-8bit-copy-1-of-4",
  copyNumber: 1,
  totalRequestedCopies: 4,
  authorizedCopiesThisRelease: 1,
  maxSignedTransactionsThisInvocation: 2,
  maxTapeoutTransactionsThisInvocation: 1,
  chainId: "56",
  targetKey: "tapeout",
  circuits: EXPECTED_CIRCUITS,
  transistors: EXPECTED_TRANSISTORS,
  netlist: "0x0100000a00000002000002010000030100000401000005010000060100000701000008010000090100000a",
  netlistHash: EXPECTED_NETLIST_HASH,
  nIn: 0,
  nOut: 8,
  nandTokenId: 0,
  latchTokenId: 1,
  burnNand: "1",
  burnLatch: "9"
});

export const EXECUTION_PLAN = Object.freeze({
  ...EXPECTED_PLAN,
  operationId: OPERATION_ID,
  copyNumber: ACTIVE_COPY_NUMBER,
  totalRequestedCopies: REQUESTED_COPY_COUNT,
  chainId: CHAIN_ID.toString(),
  netlist: NETLIST,
  nIn: N_IN,
  nOut: N_OUT,
  burnNand: REQUIRED_NAND.toString(),
  burnLatch: REQUIRED_LATCH.toString()
});

const canonicalPlan = JSON.stringify(EXECUTION_PLAN);
export const PLAN_DIGEST = keccak256(toUtf8Bytes(canonicalPlan));
export const CONFIRMATION_PHRASE =
  `BROADCAST TAPEOUT COPY 1 OF 4; UP TO 2 TX; EXACTLY 1 TAPEOUT; ` +
  `BURN 1 NAND 9 LATCH; UNSEALED; PLAN ${PLAN_DIGEST}`;

function sameAddress(left, right) {
  return getAddress(left) === getAddress(right);
}

export function assertExecutionPlan({ plan = EXECUTION_PLAN, targets = ACTIVE_TARGETS } = {}) {
  const exact = EXPECTED_PLAN;
  for (const [key, value] of Object.entries(exact)) {
    if (plan?.[key] !== value) throw new Error(`Execution plan mismatch at ${key}`);
  }
  if (Object.keys(plan ?? {}).length !== Object.keys(exact).length) {
    throw new Error("Execution plan contains unexpected fields");
  }
  if (!Array.isArray(targets) || targets.length !== 1) {
    throw new Error("Exactly one executable target is authorized");
  }
  const [target] = targets;
  if (
    target?.key !== "tapeout" ||
    target.label !== "TapeOut" ||
    !sameAddress(target.circuits, EXPECTED_CIRCUITS) ||
    !sameAddress(target.transistors, EXPECTED_TRANSISTORS) ||
    target.expectedOnchainName !== "TapeOut" ||
    target.expectedMultiplier !== 1n
  ) {
    throw new Error("Executable target is not the locked TapeOut processor");
  }
  if (keccak256(NETLIST) !== EXPECTED_NETLIST_HASH || N_IN !== 0 || N_OUT !== 8) {
    throw new Error("Locked netlist parameters changed");
  }
  return target;
}

export function assertAuthorizedTransactionIntent({ target, to, data, value = 0n }) {
  const activeTarget = assertExecutionPlan({ targets: [target] });
  if (BigInt(value) !== 0n) throw new Error("Authorized transactions must send zero BNB value");
  if (sameAddress(to, MINING)) {
    let decoded;
    try {
      decoded = miningInterface.decodeFunctionData("commitDesign", data);
    } catch {
      throw new Error("Mining transaction is not the authorized commitDesign call");
    }
    if (!sameAddress(decoded[0], activeTarget.circuits)) {
      throw new Error("commitDesign targets a different processor");
    }
    const exactData = miningInterface.encodeFunctionData("commitDesign", [decoded[0], decoded[1]]);
    if (String(data).toLowerCase() !== exactData.toLowerCase()) {
      throw new Error("commitDesign calldata is not canonical");
    }
    return "commit";
  }
  if (sameAddress(to, activeTarget.circuits)) {
    const expected = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);
    if (String(data).toLowerCase() !== expected.toLowerCase()) {
      throw new Error("Tapeout calldata differs from the locked netlist");
    }
    return "tapeout";
  }
  throw new Error("Transaction destination is outside the execution plan");
}

export function operationJournalContext(wallet, target = assertExecutionPlan()) {
  assertExecutionPlan({ targets: [target] });
  return Object.freeze({
    planDigest: PLAN_DIGEST,
    campaignId: EXECUTION_PLAN.campaignId,
    operationId: EXECUTION_PLAN.operationId,
    copyNumber: EXECUTION_PLAN.copyNumber,
    totalRequestedCopies: EXECUTION_PLAN.totalRequestedCopies,
    chainId: EXECUTION_PLAN.chainId,
    wallet: getAddress(wallet),
    target: target.key,
    circuits: getAddress(target.circuits),
    transistors: getAddress(target.transistors),
    netlistHash: EXECUTION_PLAN.netlistHash,
    nIn: EXECUTION_PLAN.nIn,
    nOut: EXECUTION_PLAN.nOut
  });
}

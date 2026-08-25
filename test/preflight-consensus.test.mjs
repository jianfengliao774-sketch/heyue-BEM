import test from "node:test";
import assert from "node:assert/strict";
import {
  assertPreflightConsensus,
  criticalPreflightState
} from "../src/preflight.mjs";
import { PINS } from "../src/constants.mjs";

function report() {
  const processorChecks = [
    { label: "TapeOut NAND token id", ok: true, actual: "0", expected: "0" },
    {
      label: "TapeOut transistors proxy bytecode",
      ok: true,
      actual: PINS.transistorsProxyCodeHash,
      expected: PINS.transistorsProxyCodeHash
    }
  ];
  return {
    ready: true,
    chainId: 56n,
    blockNumber: 100,
    walletAddress: "0x0000000000000000000000000000000000000001",
    factory: "0x0000000000000000000000000000000000000002",
    factoryOwner: "0x0000000000000000000000000000000000000003",
    isSealed: false,
    miningIsSealed: false,
    miningOwner: "0x0000000000000000000000000000000000000004",
    circuit: { hex: "0x01", hash: HASH_PLACEHOLDER, gateCount: 10 },
    calldata: "0x1234",
    checks: [...processorChecks],
    warnings: ["warning text"],
    blockers: [],
    processors: [
      {
        key: "tapeout",
        label: "TapeOut",
        circuits: "0x0000000000000000000000000000000000000005",
        expectedOnchainName: "TapeOut",
        expectedMultiplier: 1n,
        name: "TapeOut",
        transistors: "0x0000000000000000000000000000000000000006",
        nextId: 8n,
        multiplier: 1n,
        mintPrice: 1n,
        protocolFee: 2n,
        minted: 1_000_000n,
        supplyCap: 1_000_000n,
        nandBalance: 1n,
        latchBalance: 9n,
        tapeoutGas: 200_000n,
        tapeoutPaddedGas: 240_000n,
        commitGas: 50_000n,
        commitPaddedGas: 60_000n,
        simulatedCircuitId: 8n,
        checks: processorChecks
      }
    ],
    nativeBalance: 10_000n,
    feePerGas: 1_000n,
    totalEstimatedGas: 300_000n,
    estimatedGasCost: 300_000_000n
  };
}

const HASH_PLACEHOLDER = `0x${"33".repeat(32)}`;

test("critical preflight consensus excludes latest activity, balances, fee and gas volatility", () => {
  const first = report();
  const second = structuredClone(first);
  second.blockNumber += 1;
  second.feePerGas += 10n;
  second.totalEstimatedGas += 99n;
  second.estimatedGasCost += 123n;
  second.processors[0].tapeoutGas += 1n;
  second.processors[0].tapeoutPaddedGas += 1n;
  second.processors[0].commitGas += 1n;
  second.processors[0].commitPaddedGas += 1n;
  second.processors[0].nextId += 1n;
  second.processors[0].minted -= 1n;
  second.processors[0].supplyCap += 1n;
  second.processors[0].nandBalance += 10n;
  second.processors[0].latchBalance += 10n;
  second.processors[0].simulatedCircuitId += 1n;
  second.nativeBalance -= 1n;
  assert.deepEqual(assertPreflightConsensus([first, second]), criticalPreflightState(first));
});

test("critical preflight consensus requires every report to be independently ready", () => {
  const first = report();
  const notReady = structuredClone(first);
  notReady.ready = false;
  assert.throws(
    () => assertPreflightConsensus([first, notReady]),
    /report 2 is not READY/u
  );
  assert.doesNotThrow(() =>
    assertPreflightConsensus([first, notReady], { requireReady: false })
  );
});

test("critical preflight consensus includes pinned state and simulation success", () => {
  const first = report();
  const changedPin = structuredClone(first);
  changedPin.checks[1].actual = `0x${"44".repeat(32)}`;
  assert.throws(() => assertPreflightConsensus([first, changedPin]), /state\.checks/u);

  const failedSimulation = structuredClone(first);
  failedSimulation.processors[0].tapeoutGas = null;
  assert.throws(
    () => assertPreflightConsensus([first, failedSimulation]),
    /tapeoutSimulationSucceeded/u
  );
});

test("transistors proxy bytecode pin is locked", () => {
  assert.equal(
    PINS.transistorsProxyCodeHash,
    "0xeadb02c1bca8b1501036e5f32064ed69c6b4feb57dea05c4a56aad62ee492393"
  );
});

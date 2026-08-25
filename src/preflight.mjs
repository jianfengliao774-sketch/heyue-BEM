import {
  getAddress,
  hexlify,
  keccak256,
  randomBytes,
  formatEther
} from "ethers";
import {
  beaconInterface,
  circuitsInterface,
  factoryInterface,
  miningInterface,
  transistorsInterface
} from "./abi.mjs";
import {
  CHAIN_ID,
  FACTORY,
  EIP1967_IMPLEMENTATION_SLOT,
  MAX_FEE_PER_GAS,
  MAX_GAS_PER_TRANSACTION,
  MAX_PADDED_TOTAL_GAS_COST,
  MINING,
  NETLIST,
  N_IN,
  N_OUT,
  PINS,
  REQUIRED_LATCH,
  REQUIRED_NAND,
  TARGETS
} from "./constants.mjs";
import { decodeNetlist } from "./netlist.mjs";
import { redactRpcUrls } from "./provider.mjs";

const circuit = decodeNetlist(NETLIST, N_IN, N_OUT);

function sameAddress(a, b) {
  return getAddress(a) === getAddress(b);
}

async function readCall(provider, to, iface, functionName, args = []) {
  const data = iface.encodeFunctionData(functionName, args);
  const result = await provider.call({ to, data });
  return iface.decodeFunctionResult(functionName, result);
}

async function codeHash(provider, address) {
  const code = await provider.getCode(address);
  if (code === "0x") throw new Error(`No bytecode at ${address}`);
  return { bytes: (code.length - 2) / 2, hash: keccak256(code) };
}

async function eip1967Implementation(provider, proxy) {
  const value = await provider.getStorage(proxy, EIP1967_IMPLEMENTATION_SLOT);
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0+$/.test(value)) {
    throw new Error(`Missing EIP-1967 implementation slot at ${proxy}`);
  }
  return getAddress(`0x${value.slice(-40)}`);
}

function addPinCheck(checks, label, actual, expected, address = false) {
  const ok = address ? sameAddress(actual, expected) : actual.toLowerCase() === expected.toLowerCase();
  checks.push({ label, ok, actual: String(actual), expected: String(expected) });
}

function safeError(error) {
  if (error && typeof error === "object") {
    return redactRpcUrls(error.shortMessage || error.reason || error.message || "unknown error");
  }
  return redactRpcUrls(error);
}

function paddedGas(estimate) {
  return (estimate * 120n + 99n) / 100n;
}

export async function runPreflight(provider, walletAddress = null, options = {}) {
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) {
    throw new Error(`Refusing wrong chain: expected ${CHAIN_ID}, received ${network.chainId}`);
  }

  const checks = [];
  const blockers = [];
  const warnings = [];
  const blockNumber = await provider.getBlockNumber();
  const normalizedWallet = walletAddress ? getAddress(walletAddress) : null;
  const targets = options.targets ?? TARGETS;
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error("Preflight requires at least one pending target");
  }
  const calldata = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);

  if (calldata.slice(0, 10) !== "0x7bd3ac1d") {
    throw new Error("Internal ABI selector mismatch for tapeout(bytes,uint32,uint32)");
  }
  if (circuit.nandCount !== Number(REQUIRED_NAND) || circuit.latchCount !== Number(REQUIRED_LATCH)) {
    throw new Error("Locked netlist no longer matches the required token counts");
  }

  const factoryCode = await codeHash(provider, FACTORY);
  addPinCheck(checks, "Factory proxy bytecode", factoryCode.hash, PINS.factoryProxyCodeHash);
  const factoryImplementation = await eip1967Implementation(provider, FACTORY);
  addPinCheck(checks, "Factory implementation", factoryImplementation, PINS.factoryImplementation, true);
  const factoryImplCode = await codeHash(provider, factoryImplementation);
  addPinCheck(
    checks,
    "Factory implementation bytecode",
    factoryImplCode.hash,
    PINS.factoryImplementationCodeHash
  );

  const miningCode = await codeHash(provider, MINING);
  addPinCheck(checks, "Mining proxy bytecode", miningCode.hash, PINS.miningProxyCodeHash);
  const miningImplementation = await eip1967Implementation(provider, MINING);
  addPinCheck(checks, "Mining implementation", miningImplementation, PINS.miningImplementation, true);
  const miningImplCode = await codeHash(provider, miningImplementation);
  addPinCheck(
    checks,
    "Mining implementation bytecode",
    miningImplCode.hash,
    PINS.miningImplementationCodeHash
  );

  const [isSealed, factoryOwner, circuitBeacon, transistorBeacon, miningIsSealed, miningOwner] = await Promise.all([
    readCall(provider, FACTORY, factoryInterface, "isSealed").then((r) => r[0]),
    readCall(provider, FACTORY, factoryInterface, "owner").then((r) => r[0]),
    readCall(provider, FACTORY, factoryInterface, "circuitBeacon").then((r) => r[0]),
    readCall(provider, FACTORY, factoryInterface, "transistorBeacon").then((r) => r[0]),
    readCall(provider, MINING, miningInterface, "isSealed").then((r) => r[0]),
    readCall(provider, MINING, miningInterface, "owner").then((r) => r[0])
  ]);
  addPinCheck(checks, "Circuits beacon", circuitBeacon, PINS.circuitBeacon, true);
  addPinCheck(checks, "Transistors beacon", transistorBeacon, PINS.transistorBeacon, true);
  addPinCheck(checks, "Factory owner", factoryOwner, PINS.factoryOwner, true);
  addPinCheck(checks, "Mining owner", miningOwner, PINS.miningOwner, true);

  const [circuitImplementation, transistorImplementation] = await Promise.all([
    readCall(provider, circuitBeacon, beaconInterface, "implementation").then((r) => r[0]),
    readCall(provider, transistorBeacon, beaconInterface, "implementation").then((r) => r[0])
  ]);
  addPinCheck(
    checks,
    "Circuits implementation",
    circuitImplementation,
    PINS.circuitImplementation,
    true
  );
  addPinCheck(
    checks,
    "Transistors implementation",
    transistorImplementation,
    PINS.transistorImplementation,
    true
  );

  const [circuitImplCode, transistorImplCode] = await Promise.all([
    codeHash(provider, circuitImplementation),
    codeHash(provider, transistorImplementation)
  ]);
  addPinCheck(
    checks,
    "Circuits implementation bytecode",
    circuitImplCode.hash,
    PINS.circuitImplementationCodeHash
  );
  addPinCheck(
    checks,
    "Transistors implementation bytecode",
    transistorImplCode.hash,
    PINS.transistorImplementationCodeHash
  );

  if (!isSealed) {
    warnings.push(
      `Factory is NOT sealed and owner ${factoryOwner} can still upgrade protocol implementations.`
    );
  }
  if (!miningIsSealed) {
    warnings.push(`Mining contract is NOT sealed and owner ${miningOwner} can still upgrade its implementation.`);
  }

  let feePerGas = null;
  try {
    feePerGas = BigInt(await provider.send("eth_gasPrice", []));
  } catch {
    feePerGas = null;
  }
  if (feePerGas !== null && feePerGas > MAX_FEE_PER_GAS) {
    blockers.push(`RPC fee ${feePerGas} wei/gas exceeds the hard cap ${MAX_FEE_PER_GAS}`);
  }
  let totalEstimatedGas = 0n;
  const processors = [];

  for (const target of targets) {
    const targetChecks = [];
    const targetBlockers = [];
    const proxyCode = await codeHash(provider, target.circuits);
    addPinCheck(
      targetChecks,
      `${target.label} proxy bytecode`,
      proxyCode.hash,
      PINS.circuitsProxyCodeHash
    );

    const [registered, name, transistors, factory, nextId, multiplier] = await Promise.all([
      readCall(provider, FACTORY, factoryInterface, "isCPU", [target.circuits]).then((r) => r[0]),
      readCall(provider, target.circuits, circuitsInterface, "name").then((r) => r[0]),
      readCall(provider, target.circuits, circuitsInterface, "transistors").then((r) => r[0]),
      readCall(provider, target.circuits, circuitsInterface, "factory").then((r) => r[0]),
      readCall(provider, target.circuits, circuitsInterface, "nextId").then((r) => r[0]),
      readCall(provider, MINING, miningInterface, "processorMultiplier", [target.circuits]).then((r) => r[0])
    ]);

    targetChecks.push({ label: `${target.label} registered CPU`, ok: registered, actual: String(registered), expected: "true" });
    targetChecks.push({
      label: `${target.label} on-chain name`,
      ok: name === target.expectedOnchainName,
      actual: name,
      expected: target.expectedOnchainName
    });
    addPinCheck(targetChecks, `${target.label} factory`, factory, FACTORY, true);
    addPinCheck(targetChecks, `${target.label} transistors`, transistors, target.transistors, true);
    const transistorsProxyCode = await codeHash(provider, transistors);
    addPinCheck(
      targetChecks,
      `${target.label} transistors proxy bytecode`,
      transistorsProxyCode.hash,
      PINS.transistorsProxyCodeHash
    );
    targetChecks.push({
      label: `${target.label} mining multiplier`,
      ok: multiplier === target.expectedMultiplier,
      actual: String(multiplier),
      expected: String(target.expectedMultiplier)
    });

    const [mintPrice, protocolFee, minted, supplyCap, nandId, latchId] = await Promise.all([
      readCall(provider, transistors, transistorsInterface, "mintPrice").then((r) => r[0]),
      readCall(provider, transistors, transistorsInterface, "protocolFee").then((r) => r[0]),
      readCall(provider, transistors, transistorsInterface, "minted").then((r) => r[0]),
      readCall(provider, transistors, transistorsInterface, "supplyCap").then((r) => r[0]),
      readCall(provider, transistors, transistorsInterface, "NAND").then((r) => r[0]),
      readCall(provider, transistors, transistorsInterface, "LATCH").then((r) => r[0])
    ]);
    targetChecks.push({ label: `${target.label} NAND token id`, ok: nandId === 0n, actual: String(nandId), expected: "0" });
    targetChecks.push({ label: `${target.label} LATCH token id`, ok: latchId === 1n, actual: String(latchId), expected: "1" });

    let nandBalance = null;
    let latchBalance = null;
    let tapeoutGas = null;
    let tapeoutPaddedGas = null;
    let commitGas = null;
    let commitPaddedGas = null;
    let simulatedCircuitId = null;

    if (normalizedWallet) {
      [nandBalance, latchBalance] = await Promise.all([
        readCall(provider, transistors, transistorsInterface, "balanceOf", [normalizedWallet, 0n]).then((r) => r[0]),
        readCall(provider, transistors, transistorsInterface, "balanceOf", [normalizedWallet, 1n]).then((r) => r[0])
      ]);
      if (nandBalance < REQUIRED_NAND) {
        targetBlockers.push(`needs ${REQUIRED_NAND} NAND but wallet holds ${nandBalance}`);
      }
      if (latchBalance < REQUIRED_LATCH) {
        targetBlockers.push(`needs ${REQUIRED_LATCH} LATCH but wallet holds ${latchBalance}`);
      }

      if (targetBlockers.length === 0) {
        try {
          const result = await provider.call({ from: normalizedWallet, to: target.circuits, data: calldata });
          simulatedCircuitId = circuitsInterface.decodeFunctionResult("tapeout", result)[0];
          tapeoutGas = await provider.estimateGas({ from: normalizedWallet, to: target.circuits, data: calldata });
          tapeoutPaddedGas = paddedGas(tapeoutGas);
          if (tapeoutPaddedGas > MAX_GAS_PER_TRANSACTION) {
            targetBlockers.push(
              `padded tapeout gas ${tapeoutPaddedGas} exceeds hard cap ${MAX_GAS_PER_TRANSACTION}`
            );
          }
          totalEstimatedGas += tapeoutPaddedGas;
        } catch (error) {
          targetBlockers.push(`tapeout simulation failed: ${safeError(error)}`);
        }

        if (multiplier > 0n) {
          try {
            const salt = hexlify(randomBytes(32));
            const commitment = (
              await readCall(provider, MINING, miningInterface, "designCommitment", [
                normalizedWallet,
                target.circuits,
                circuit.hash,
                salt
              ])
            )[0];
            const commitData = miningInterface.encodeFunctionData("commitDesign", [target.circuits, commitment]);
            commitGas = await provider.estimateGas({ from: normalizedWallet, to: MINING, data: commitData });
            commitPaddedGas = paddedGas(commitGas);
            if (commitPaddedGas > MAX_GAS_PER_TRANSACTION) {
              targetBlockers.push(
                `padded commit gas ${commitPaddedGas} exceeds hard cap ${MAX_GAS_PER_TRANSACTION}`
              );
            }
            totalEstimatedGas += commitPaddedGas;
          } catch (error) {
            targetBlockers.push(`anti-front-running commit simulation failed: ${safeError(error)}`);
          }
        }
      }
    }

    processors.push({
      ...target,
      checks: targetChecks,
      blockers: targetBlockers,
      name,
      transistors,
      nextId,
      multiplier,
      mintPrice,
      protocolFee,
      minted,
      supplyCap,
      nandBalance,
      latchBalance,
      tapeoutGas,
      tapeoutPaddedGas,
      commitGas,
      commitPaddedGas,
      simulatedCircuitId
    });
    checks.push(...targetChecks);
    blockers.push(...targetBlockers.map((message) => `${target.label}: ${message}`));
  }

  const failedPins = checks.filter((check) => !check.ok);
  blockers.push(...failedPins.map((check) => `pin mismatch: ${check.label}`));

  let nativeBalance = null;
  let estimatedGasCost = null;
  if (normalizedWallet) {
    nativeBalance = await provider.getBalance(normalizedWallet);
    if (feePerGas !== null) {
      estimatedGasCost = (totalEstimatedGas * feePerGas * 125n) / 100n;
      if (nativeBalance < estimatedGasCost) {
        blockers.push(
          `wallet BNB balance ${formatEther(nativeBalance)} is below the padded gas estimate ${formatEther(estimatedGasCost)}`
        );
      }
      if (estimatedGasCost > MAX_PADDED_TOTAL_GAS_COST) {
        blockers.push(
          `padded gas estimate ${formatEther(estimatedGasCost)} BNB exceeds hard cap ${formatEther(MAX_PADDED_TOTAL_GAS_COST)} BNB`
        );
      }
    } else {
      blockers.push("RPC did not return a usable gas price");
    }
  }

  return {
    ready: normalizedWallet !== null && blockers.length === 0,
    chainId: network.chainId,
    blockNumber,
    walletAddress: normalizedWallet,
    factory: FACTORY,
    factoryOwner,
    isSealed,
    miningIsSealed,
    miningOwner,
    circuit,
    calldata,
    checks,
    warnings,
    blockers,
    processors,
    nativeBalance,
    feePerGas,
    totalEstimatedGas,
    estimatedGasCost
  };
}

function canonicalScalar(value) {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Preflight state contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalScalar);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalScalar(value[key])])
    );
  }
  if (value === undefined) return null;
  throw new Error(`Unsupported preflight state value type: ${typeof value}`);
}

function normalizedChecks(checks) {
  if (!Array.isArray(checks)) throw new Error("Preflight report is missing checks");
  return checks
    .map(({ label, ok, actual, expected }) => ({ label, ok, actual, expected }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// This snapshot intentionally excludes latest-block activity and pricing data:
// blockNumber, nextId, minted/supplyCap, token/BNB balances, simulated circuit
// id, feePerGas, gas estimates and gas-derived cost fields. Independent honest
// RPCs can be a few blocks apart. Every report must separately be READY before
// use, so insufficient balances or a failed simulation still fail closed. The
// consensus snapshot retains pins, owners/sealed flags, CPU relationships,
// names, multipliers, token ids, code hashes and simulation success booleans.
export function criticalPreflightState(report) {
  if (!report || typeof report !== "object") throw new Error("Invalid preflight report");
  if (!Array.isArray(report.processors) || report.processors.length === 0) {
    throw new Error("Preflight report is missing processors");
  }

  const processors = report.processors
    .map((processor) => ({
      key: processor.key,
      label: processor.label,
      circuits: processor.circuits,
      expectedOnchainName: processor.expectedOnchainName,
      expectedMultiplier: processor.expectedMultiplier,
      name: processor.name,
      transistors: processor.transistors,
      multiplier: processor.multiplier,
      mintPrice: processor.mintPrice,
      protocolFee: processor.protocolFee,
      tapeoutSimulationSucceeded:
        processor.tapeoutGas !== null && processor.tapeoutGas !== undefined,
      commitSimulationSucceeded:
        processor.multiplier === 0n ||
        (processor.commitGas !== null && processor.commitGas !== undefined),
      checks: normalizedChecks(processor.checks)
    }))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));

  return canonicalScalar({
    chainId: report.chainId,
    walletAddress: report.walletAddress,
    factory: report.factory,
    factoryOwner: report.factoryOwner,
    isSealed: report.isSealed,
    miningIsSealed: report.miningIsSealed,
    miningOwner: report.miningOwner,
    circuit: report.circuit,
    calldata: report.calldata,
    checks: normalizedChecks(report.checks),
    processors
  });
}

function firstDifference(left, right, path = "state") {
  if (Object.is(left, right)) return null;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return path;
    if (left.length !== right.length) return `${path}.length`;
    for (let index = 0; index < left.length; index += 1) {
      const found = firstDifference(left[index], right[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (left && right && typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return `${path} keys`;
    for (let index = 0; index < leftKeys.length; index += 1) {
      if (leftKeys[index] !== rightKeys[index]) return `${path} keys`;
      const key = leftKeys[index];
      const found = firstDifference(left[key], right[key], `${path}.${key}`);
      if (found) return found;
    }
    return null;
  }
  return path;
}

export function assertPreflightConsensus(reports, options = {}) {
  if (!Array.isArray(reports) || reports.length < 2) {
    throw new Error("At least two preflight reports are required for consensus");
  }
  const requireReady = options.requireReady ?? true;
  if (typeof requireReady !== "boolean") throw new Error("requireReady must be boolean");
  if (requireReady) {
    const notReady = reports.findIndex((report) => report?.ready !== true);
    if (notReady !== -1) {
      throw new Error(`Preflight report ${notReady + 1} is not READY`);
    }
  }
  const snapshots = reports.map(criticalPreflightState);
  for (let index = 1; index < snapshots.length; index += 1) {
    const mismatch = firstDifference(snapshots[0], snapshots[index]);
    if (mismatch) {
      throw new Error(
        `Preflight critical state mismatch between reports 1 and ${index + 1} at ${mismatch}`
      );
    }
  }
  return snapshots[0];
}

export function printPreflight(report) {
  process.stdout.write("\nTapeOut 8-bit Johnson counter preflight\n");
  process.stdout.write(`Chain: BNB Smart Chain (${report.chainId}) at block ${report.blockNumber}\n`);
  process.stdout.write(`Wallet: ${report.walletAddress ?? "not supplied (inspection only)"}\n`);
  process.stdout.write(`Factory: ${report.factory}\n`);
  process.stdout.write(`Factory sealed: ${report.isSealed ? "YES" : "NO"}\n`);
  process.stdout.write(`Mining contract sealed: ${report.miningIsSealed ? "YES" : "NO"}\n`);
  process.stdout.write(`Netlist: ${report.circuit.hex}\n`);
  process.stdout.write(`Netlist hash: ${report.circuit.hash}\n`);
  process.stdout.write(
    `Decoded: ${report.circuit.gateCount} elements = ${report.circuit.nandCount} NAND + ${report.circuit.latchCount} LATCH, nIn=${report.circuit.nIn}, nOut=${report.circuit.nOut}, nState=${report.circuit.nState}\n`
  );
  process.stdout.write(`Unsigned tapeout calldata: ${report.calldata}\n`);

  for (const item of report.processors) {
    process.stdout.write(`\n[${item.label}]\n`);
    process.stdout.write(`Circuits: ${item.circuits}\n`);
    process.stdout.write(`Transistors: ${item.transistors}\n`);
    process.stdout.write(`Current next circuit id: ${item.nextId}\n`);
    process.stdout.write(`Mining multiplier: ${item.multiplier}\n`);
    process.stdout.write(`Supply: ${item.minted}/${item.supplyCap}${item.minted >= item.supplyCap ? " (fully minted)" : ""}\n`);
    process.stdout.write(`Mint price: ${formatEther(item.mintPrice)} BNB; protocol fee: ${formatEther(item.protocolFee)} BNB\n`);
    if (report.walletAddress) {
      process.stdout.write(`Wallet tokens: NAND ${item.nandBalance}/${REQUIRED_NAND}; LATCH ${item.latchBalance}/${REQUIRED_LATCH}\n`);
      process.stdout.write(
        `Gas estimates (raw / padded 120%): commit ${item.commitGas ?? "n/a"} / ${item.commitPaddedGas ?? "n/a"}; tapeout ${item.tapeoutGas ?? "n/a"} / ${item.tapeoutPaddedGas ?? "n/a"}\n`
      );
      process.stdout.write(`Simulated circuit id: ${item.simulatedCircuitId ?? "n/a"}\n`);
    }
  }

  if (report.walletAddress) {
    process.stdout.write(`\nWallet BNB: ${formatEther(report.nativeBalance)}\n`);
    process.stdout.write(`Total padded gas (120%): ${report.totalEstimatedGas}\n`);
    process.stdout.write(`Padded estimated gas cost: ${report.estimatedGasCost === null ? "n/a" : `${formatEther(report.estimatedGasCost)} BNB`}\n`);
  }
  for (const warning of report.warnings) process.stdout.write(`WARNING: ${warning}\n`);
  for (const blocker of report.blockers) process.stdout.write(`BLOCKED: ${blocker}\n`);
  process.stdout.write(`\nResult: ${report.ready ? "READY TO REQUEST FINAL CONFIRMATION" : "NOT READY / NO TRANSACTION SENT"}\n`);
}

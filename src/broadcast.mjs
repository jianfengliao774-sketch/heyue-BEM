import { Wallet, Contract, Transaction, getAddress, hexlify, keccak256, randomBytes } from "ethers";
import { fileURLToPath } from "node:url";
import { circuitsInterface, miningInterface } from "./abi.mjs";
import {
  ACTIVE_COPY_NUMBER,
  ACTIVE_TARGETS,
  CHAIN_ID,
  JOURNAL_PATH,
  MAX_FEE_PER_GAS,
  MAX_GAS_PER_TRANSACTION,
  MINING,
  NETLIST,
  N_IN,
  N_OUT,
  OPERATION_ID,
  RECEIPT_CONFIRMATIONS,
  REQUESTED_COPY_COUNT
} from "./constants.mjs";
import {
  appendJournal,
  assertNoCrossIntentReuse,
  assertNoSiblingOperationConflict,
  assertOperationRecords,
  journalKey,
  latestRecord,
  legacyJournalKey,
  readJournal,
  recordsFor
} from "./journal.mjs";
import { readEncryptedKeystore, readKeystoreAddress } from "./keystore.mjs";
import { assertRecentBlockQuorum, createQuorumProviders } from "./provider.mjs";
import { assertPreflightConsensus, printPreflight, runPreflight } from "./preflight.mjs";
import { installSafeErrorHandlers } from "./errors.mjs";
import { getReceiptConsensus, waitForReceiptConsensus } from "./receipt-quorum.mjs";
import {
  assertAllowedSignedTransaction,
  reproducePreparedTransaction,
  transactionManifest
} from "./transaction.mjs";
import { verifyTapeoutReceipt } from "./verification.mjs";
import {
  CONFIRMATION_PHRASE,
  EXECUTION_PLAN,
  PLAN_DIGEST,
  assertAuthorizedTransactionIntent,
  assertExecutionPlan,
  operationJournalContext
} from "./execution-plan.mjs";

installSafeErrorHandlers();

if (process.env.TAPEOUT_EXCLUSIVE_LOCK_HELD !== "1") {
  throw new Error("Run broadcast.ps1 so the exclusive transaction lock and ACL checks are enforced");
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

if (argument("--confirm") !== CONFIRMATION_PHRASE) {
  throw new Error("Exact broadcast confirmation phrase was not supplied; no transaction sent");
}
assertExecutionPlan();

let password = "";
for await (const chunk of process.stdin) {
  password += chunk.toString();
  if (password.length > 4_096) throw new Error("Password input is unexpectedly large");
}
password = password.replace(/[\r\n]+$/, "");
if (!password) throw new Error("Keystore password must be supplied through standard input");

const expectedAddress = await readKeystoreAddress();
let wallet;
try {
  const encrypted = await readEncryptedKeystore();
  try {
    wallet = await Wallet.fromEncryptedJson(encrypted, password);
  } catch {
    throw new Error("Keystore could not be unlocked; no transaction sent");
  }
} finally {
  password = "";
}
if (getAddress(wallet.address) !== expectedAddress) {
  throw new Error("Unlocked wallet address does not match the keystore metadata");
}

const quorum = await createQuorumProviders({ minTrustGroups: 2 });
const quorumEntries = quorum.providers;
const provider = quorumEntries[0].provider;
const rpcUrl = quorumEntries[0].rpcUrl;
wallet = wallet.connect(provider);

let signedTransactionsThisInvocation = 0;
let tapeoutTransactionsThisInvocation = 0;

function authorizeSigning(intent) {
  const kind = assertAuthorizedTransactionIntent(intent);
  if (signedTransactionsThisInvocation >= EXECUTION_PLAN.maxSignedTransactionsThisInvocation) {
    throw new Error("This invocation reached its two-signature safety limit");
  }
  if (
    kind === "tapeout" &&
    tapeoutTransactionsThisInvocation >= EXECUTION_PLAN.maxTapeoutTransactionsThisInvocation
  ) {
    throw new Error("This invocation already signed its one authorized tapeout transaction");
  }
  signedTransactionsThisInvocation += 1;
  if (kind === "tapeout") tapeoutTransactionsThisInvocation += 1;
  return kind;
}

function appendOperationJournal(event) {
  const target = ACTIVE_TARGETS[0];
  return appendJournal({
    ...event,
    ...operationJournalContext(wallet.address, target)
  });
}

async function runQuorumPreflight(targets) {
  const before = await assertRecentBlockQuorum(quorumEntries);
  const reports = await Promise.all(
    quorumEntries.map((entry) => runPreflight(entry.provider, wallet.address, { targets }))
  );
  assertPreflightConsensus(reports);
  const blocked = reports.find((report) => !report.ready);
  if (blocked) throw new Error("At least one independent RPC blocked the preflight");
  const after = await assertRecentBlockQuorum(quorumEntries);
  process.stdout.write(
    `RPC quorum: ${quorumEntries.map((entry) => `${entry.trustGroup} ${entry.rpcUrl}`).join(" + ")}; ` +
      `common blocks ${before.commonBlockNumber}/${after.commonBlockNumber}\n`
  );
  return reports[0];
}

async function estimateGasQuorum(transaction) {
  const estimates = await Promise.all(
    quorumEntries.map((entry) => entry.provider.estimateGas(transaction))
  );
  return estimates.reduce((largest, estimate) => (estimate > largest ? estimate : largest), 0n);
}

async function nextNonceQuorum() {
  const counts = await Promise.all(
    quorumEntries.map(async (entry) => {
      const [latest, pending] = await Promise.all([
        entry.provider.getTransactionCount(wallet.address, "latest"),
        entry.provider.getTransactionCount(wallet.address, "pending")
      ]);
      return { latest, pending };
    })
  );
  const first = counts[0];
  if (counts.some((item) => item.latest !== first.latest || item.pending !== first.pending)) {
    throw new Error("Independent RPCs disagree on the wallet nonce; no transaction signed");
  }
  if (first.pending !== first.latest) {
    throw new Error(`Wallet has an unresolved pending nonce at ${first.latest}; no transaction signed`);
  }
  return first.latest;
}

async function gasPriceQuorum() {
  const prices = await Promise.all(
    quorumEntries.map(async (entry) => BigInt(await entry.provider.send("eth_gasPrice", [])))
  );
  const gasPrice = prices.reduce((largest, price) => (price > largest ? price : largest), 0n);
  if (gasPrice <= 0n || gasPrice > MAX_FEE_PER_GAS) {
    throw new Error(`Quorum gas price ${gasPrice} is outside the allowed range`);
  }
  return gasPrice;
}

async function broadcastSigned(label, signed, expectedHash) {
  const attempts = await Promise.allSettled(
    quorumEntries.map((entry) => entry.provider.broadcastTransaction(signed))
  );
  const responses = attempts.filter((item) => item.status === "fulfilled").map((item) => item.value);
  if (responses.some((response) => response.hash.toLowerCase() !== expectedHash.toLowerCase())) {
    throw new Error(`${label} RPC hash mismatch; transaction state is uncertain. Inspect ${expectedHash} before retrying`);
  }
  if (responses.length > 0) return responses[0];

  const existingAttempts = await Promise.allSettled(
    quorumEntries.map((entry) => entry.provider.getTransaction(expectedHash))
  );
  for (const item of existingAttempts) {
    if (item.status === "fulfilled" && item.value?.hash?.toLowerCase() === expectedHash.toLowerCase()) {
      return item.value;
    }
  }
  throw new Error(`${label} broadcast result is uncertain; inspect transaction ${expectedHash} before any retry`);
}

async function signAndBroadcast({ label, target, to, data, value = 0n, onSigned }) {
  if (typeof onSigned !== "function") {
    throw new Error(`${label} requires a durable prepared-journal callback before signing`);
  }
  await runQuorumPreflight([target]);
  const gasEstimate = await estimateGasQuorum({ from: wallet.address, to, data, value });
  const gasLimit = (gasEstimate * 120n + 99n) / 100n;
  if (gasLimit > MAX_GAS_PER_TRANSACTION) {
    throw new Error(`${label} gas limit ${gasLimit} exceeds hard cap ${MAX_GAS_PER_TRANSACTION}`);
  }
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) throw new Error(`Chain changed to ${network.chainId}`);

  const [nonce, gasPrice] = await Promise.all([nextNonceQuorum(), gasPriceQuorum()]);
  authorizeSigning({ target, to, data, value });
  const signed = await wallet.signTransaction({
    type: 0,
    chainId: CHAIN_ID,
    nonce,
    to,
    data,
    value,
    gasLimit,
    gasPrice
  });
  const decoded = Transaction.from(signed);
  assertAllowedSignedTransaction(decoded, { label, walletAddress: wallet.address, to, data, value });

  const expectedHash = keccak256(signed);
  const manifest = transactionManifest(decoded, expectedHash);
  await onSigned(expectedHash, manifest);
  return broadcastSigned(label, signed, expectedHash);
}

async function resumePreparedTransaction({ label, target, prepared, expectedHash, to, data, value = 0n }) {
  await runQuorumPreflight([target]);
  authorizeSigning({ target, to, data, value });
  const { signed } = await reproducePreparedTransaction({ wallet, prepared, expectedHash, label, to, data, value });
  process.stdout.write(`RECOVER ${label}: rebroadcasting only the exact prepared transaction ${expectedHash}\n`);
  return broadcastSigned(label, signed, expectedHash);
}

async function waitForNextBlock(blockNumber) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if ((await provider.getBlockNumber()) > blockNumber) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Timed out waiting for a block after ${blockNumber}; do not blindly retry`);
}

function matchingPrepared(records, phase, hashField, hash) {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record.phase === phase && record[hashField]?.toLowerCase() === hash.toLowerCase()) return record;
  }
  return null;
}

async function ensureCommitFinalized({ target, records, key, netlistHash, commitTxHash }) {
  const prepared = matchingPrepared(records, "commit_prepared", "commitTxHash", commitTxHash);
  let receipt = await getReceiptConsensus(quorumEntries, commitTxHash);
  if (!receipt) {
    if (!prepared?.salt || !prepared?.commitment || !prepared?.transaction) {
      throw new Error(`${target.label} commit ${commitTxHash} has no complete exact-hash recovery manifest`);
    }
    const commitments = await Promise.all(
      quorumEntries.map(async (entry) => {
        const mining = new Contract(MINING, miningInterface, entry.provider);
        return mining.designCommitment(wallet.address, target.circuits, netlistHash, prepared.salt);
      })
    );
    if (commitments.some((commitment) => commitment.toLowerCase() !== commitments[0].toLowerCase())) {
      throw new Error(`${target.label} independent RPCs disagree on the prepared commitment`);
    }
    if (commitments[0].toLowerCase() !== prepared.commitment.toLowerCase()) {
      throw new Error(`${target.label} prepared commitment cannot be reproduced`);
    }
    const commitData = miningInterface.encodeFunctionData("commitDesign", [target.circuits, commitments[0]]);
    const response = await resumePreparedTransaction({
      label: `${target.label} commitDesign`,
      target,
      prepared,
      expectedHash: commitTxHash,
      to: MINING,
      data: commitData,
      value: 0n
    });
    await appendOperationJournal({
      key,
      target: target.key,
      phase: "commit_sent",
      commitTxHash: response.hash,
      salt: prepared.salt,
      commitment: prepared.commitment
    });
    receipt = await waitForReceiptConsensus(quorumEntries, response.hash, RECEIPT_CONFIRMATIONS);
  } else {
    receipt = await waitForReceiptConsensus(quorumEntries, receipt.hash, RECEIPT_CONFIRMATIONS);
  }

  if (!receipt.from || getAddress(receipt.from) !== getAddress(wallet.address)) {
    throw new Error(`${target.label} commit sender mismatch in ${receipt.hash}`);
  }
  if (!receipt.to || getAddress(receipt.to) !== getAddress(MINING)) {
    throw new Error(`${target.label} commit target mismatch in ${receipt.hash}`);
  }
  if (receipt.status !== 1) {
    await appendOperationJournal({
      key,
      target: target.key,
      phase: "commit_failed",
      commitTxHash: receipt.hash
    });
    return null;
  }

  const source = prepared ?? records.findLast((record) => record.commitTxHash === commitTxHash) ?? {};
  const mined = {
    key,
    target: target.key,
    phase: "commit_mined",
    commitTxHash,
    salt: source.salt ?? null,
    commitment: source.commitment ?? null,
    blockNumber: receipt.blockNumber
  };
  await appendOperationJournal(mined);
  return mined;
}

async function handleTarget(target, journalEvents) {
  const netlistHash = keccak256(NETLIST);
  const key = journalKey(
    wallet.address,
    target.circuits,
    netlistHash,
    OPERATION_ID,
    ACTIVE_COPY_NUMBER
  );
  let records = recordsFor(journalEvents, key);
  const journalContext = operationJournalContext(wallet.address, target);
  assertOperationRecords(records, { key, ...journalContext });

  const alreadyVerified = latestRecord(records, ["verified"]);
  if (alreadyVerified) {
    process.stdout.write(
      `SKIP ${target.label}: journal already verified circuit #${alreadyVerified.circuitId} (${alreadyVerified.tapeoutTxHash})\n`
    );
    return;
  }

  const tapeoutState = latestRecord(records, ["tapeout_prepared", "tapeout_sent", "tapeout_failed"]);
  if (tapeoutState?.phase === "tapeout_failed") {
    throw new Error(`${target.label} operation is terminally blocked by its failed tapeout transaction`);
  }
  if (tapeoutState && tapeoutState.phase !== "tapeout_failed") {
    let receipt = await getReceiptConsensus(quorumEntries, tapeoutState.tapeoutTxHash);
    if (!receipt) {
      const prepared = matchingPrepared(
        records,
        "tapeout_prepared",
        "tapeoutTxHash",
        tapeoutState.tapeoutTxHash
      );
      const tapeoutData = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);
      const commitTxHash = tapeoutState.commitTxHash ?? prepared?.commitTxHash;
      if (!commitTxHash) throw new Error(`${target.label} prepared tapeout has no associated commit hash`);
      const commitMined = await ensureCommitFinalized({ target, records, key, netlistHash, commitTxHash });
      if (!commitMined) {
        throw new Error(`${target.label} prerequisite commit failed; refusing prepared tapeout ${tapeoutState.tapeoutTxHash}`);
      }
      const response = await resumePreparedTransaction({
        label: `${target.label} tapeout`,
        target,
        prepared,
        expectedHash: tapeoutState.tapeoutTxHash,
        to: target.circuits,
        data: tapeoutData,
        value: 0n
      });
      await appendOperationJournal({
        key,
        target: target.key,
        phase: "tapeout_sent",
        tapeoutTxHash: response.hash,
        commitTxHash: tapeoutState.commitTxHash ?? prepared.commitTxHash
      });
      receipt = await waitForReceiptConsensus(quorumEntries, response.hash, RECEIPT_CONFIRMATIONS);
    }
    if (receipt.status === 1) {
      receipt = await waitForReceiptConsensus(quorumEntries, receipt.hash, RECEIPT_CONFIRMATIONS);
      await verifyTapeoutReceipt({
        provider,
        auditProviders: quorumEntries.slice(1).map((entry) => entry.provider),
        target,
        receipt,
        key,
        expectedAuthor: wallet.address,
        journalContext
      });
      return;
    }
    const confirmedFailedReceipt = await waitForReceiptConsensus(
      quorumEntries,
      receipt.hash,
      RECEIPT_CONFIRMATIONS
    );
    if (confirmedFailedReceipt.status !== 0) {
      throw new Error(`${target.label} tapeout receipt status changed during confirmation`);
    }
    await appendOperationJournal({
      key,
      target: target.key,
      phase: "tapeout_failed",
      tapeoutTxHash: confirmedFailedReceipt.hash
    });
    throw new Error(
      `${target.label} tapeout failed after ${RECEIPT_CONFIRMATIONS} confirmations; this run stops before any replacement`
    );
  }

  const mining = new Contract(MINING, miningInterface, provider);
  let commitMined = latestRecord(records, ["commit_mined"]);
  if (commitMined) {
    commitMined = await ensureCommitFinalized({
      target,
      records,
      key,
      netlistHash,
      commitTxHash: commitMined.commitTxHash
    });
  }
  if (!commitMined) {
    const commitState = latestRecord(records, ["commit_prepared", "commit_sent", "commit_failed"]);
    if (commitState?.phase === "commit_failed") {
      throw new Error(`${target.label} operation is terminally blocked by its failed commit transaction`);
    }
    if (commitState && commitState.phase !== "commit_failed") {
      commitMined = await ensureCommitFinalized({
        target,
        records,
        key,
        netlistHash,
        commitTxHash: commitState.commitTxHash
      });
      if (!commitMined) {
        throw new Error(
          `${target.label} commit failed after ${RECEIPT_CONFIRMATIONS} confirmations; rerun only after reviewing the journal`
        );
      }
    }
  }

  if (!commitMined) {
    const salt = hexlify(randomBytes(32));
    const commitment = await mining.designCommitment(wallet.address, target.circuits, netlistHash, salt);
    const commitData = miningInterface.encodeFunctionData("commitDesign", [target.circuits, commitment]);
    const commitTx = await signAndBroadcast({
      label: `${target.label} commitDesign`,
      target,
      to: MINING,
      data: commitData,
      onSigned: (commitTxHash, transaction) => appendOperationJournal({
        key,
        target: target.key,
        phase: "commit_prepared",
        commitTxHash,
        transaction,
        salt,
        commitment
      })
    });
    await appendOperationJournal({
      key,
      target: target.key,
      phase: "commit_sent",
      commitTxHash: commitTx.hash,
      salt,
      commitment
    });
    process.stdout.write(`SENT ${target.label} anti-front-running commit: ${commitTx.hash}\n`);
    const receipt = await waitForReceiptConsensus(quorumEntries, commitTx.hash, RECEIPT_CONFIRMATIONS);
    if (!receipt || receipt.status !== 1) throw new Error(`Commit transaction failed for ${target.label}`);
    commitMined = {
      key,
      target: target.key,
      phase: "commit_mined",
      commitTxHash: commitTx.hash,
      salt,
      commitment,
      blockNumber: receipt.blockNumber
    };
    await appendOperationJournal(commitMined);
  }

  await waitForNextBlock(commitMined.blockNumber);

  const tapeoutData = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);
  const tapeoutTx = await signAndBroadcast({
    label: `${target.label} tapeout`,
    target,
    to: target.circuits,
    data: tapeoutData,
    value: 0n,
    onSigned: (tapeoutTxHash, transaction) => appendOperationJournal({
      key,
      target: target.key,
      phase: "tapeout_prepared",
      tapeoutTxHash,
      transaction,
      commitTxHash: commitMined.commitTxHash
    })
  });
  await appendOperationJournal({
    key,
    target: target.key,
    phase: "tapeout_sent",
    tapeoutTxHash: tapeoutTx.hash,
    commitTxHash: commitMined.commitTxHash
  });
  process.stdout.write(`SENT ${target.label} irreversible tapeout: ${tapeoutTx.hash}\n`);
  const receipt = await waitForReceiptConsensus(quorumEntries, tapeoutTx.hash, RECEIPT_CONFIRMATIONS);
  await verifyTapeoutReceipt({
    provider,
    auditProviders: quorumEntries.slice(1).map((entry) => entry.provider),
    target,
    receipt,
    key,
    expectedAuthor: wallet.address,
    journalContext
  });
}

try {
  process.stdout.write(`Verified RPC: ${rpcUrl}\n`);
  process.stdout.write(
    `Authorized operation: TapeOut copy ${ACTIVE_COPY_NUMBER} of ${REQUESTED_COPY_COUNT} (${OPERATION_ID})\n` +
      `Plan digest: ${PLAN_DIGEST}\n`
  );
  let journalEvents = await readJournal();
  assertNoCrossIntentReuse(journalEvents);
  for (const target of ACTIVE_TARGETS) {
    const netlistHash = keccak256(NETLIST);
    const legacyKey = legacyJournalKey(wallet.address, target.circuits, netlistHash);
    if (recordsFor(journalEvents, legacyKey).length > 0) {
      throw new Error(`${target.label} has legacy journal records; no new transaction may be signed`);
    }
    const key = journalKey(
      wallet.address,
      target.circuits,
      netlistHash,
      OPERATION_ID,
      ACTIVE_COPY_NUMBER
    );
    const records = recordsFor(journalEvents, key);
    const journalContext = operationJournalContext(wallet.address, target);
    assertNoSiblingOperationConflict(journalEvents, key, journalContext);
    assertOperationRecords(records, { key, ...journalContext });
    if (latestRecord(records, ["verified"])) continue;
    const state = latestRecord(records, ["tapeout_prepared", "tapeout_sent", "tapeout_failed"]);
    if (state?.phase === "tapeout_failed") {
      throw new Error(`${target.label} operation is terminally blocked by its failed tapeout transaction`);
    }
    const commitState = latestRecord(records, ["commit_prepared", "commit_sent", "commit_failed"]);
    if (commitState?.phase === "commit_failed") {
      throw new Error(`${target.label} operation is terminally blocked by its failed commit transaction`);
    }
    if (!state) continue;
    const receipt = await getReceiptConsensus(quorumEntries, state.tapeoutTxHash);
    if (!receipt) {
      const prepared = matchingPrepared(records, "tapeout_prepared", "tapeoutTxHash", state.tapeoutTxHash);
      if (!prepared?.transaction) {
        throw new Error(`${target.label} has unresolved tapeout ${state.tapeoutTxHash} without a recovery manifest`);
      }
      process.stdout.write(`RECOVERABLE ${target.label} tapeout ${state.tapeoutTxHash}: exact-hash rebroadcast only.\n`);
      continue;
    }
    if (receipt.status === 1) {
      const confirmedReceipt = await waitForReceiptConsensus(
        quorumEntries,
        receipt.hash,
        RECEIPT_CONFIRMATIONS
      );
      await verifyTapeoutReceipt({
        provider,
        auditProviders: quorumEntries.slice(1).map((entry) => entry.provider),
        target,
        receipt: confirmedReceipt,
        key,
        expectedAuthor: wallet.address,
        journalContext
      });
    }
  }
  journalEvents = await readJournal();
  assertNoCrossIntentReuse(journalEvents);
  const pendingTargets = ACTIVE_TARGETS.filter((target) => {
    const key = journalKey(
      wallet.address,
      target.circuits,
      keccak256(NETLIST),
      OPERATION_ID,
      ACTIVE_COPY_NUMBER
    );
    const records = recordsFor(journalEvents, key);
    const journalContext = operationJournalContext(wallet.address, target);
    assertNoSiblingOperationConflict(journalEvents, key, journalContext);
    assertOperationRecords(records, { key, ...journalContext });
    return !latestRecord(records, ["verified"]);
  });
  if (pendingTargets.length === 0) {
    process.stdout.write(`TapeOut copy ${ACTIVE_COPY_NUMBER} was already verified. No transaction sent.\n`);
    process.exitCode = 0;
  } else {
    const report = await runQuorumPreflight(pendingTargets);
    printPreflight(report);
    if (!report.ready) throw new Error("Fresh preflight is blocked; no transaction sent");

    process.stdout.write(
      `\nFINAL CONFIRMATION ACCEPTED. Starting TapeOut copy ${ACTIVE_COPY_NUMBER}: commit + tapeout (maximum 2 transactions).\n`
    );
    for (const target of pendingTargets) await handleTarget(target, journalEvents);
    process.stdout.write(
      `\nTapeOut copy ${ACTIVE_COPY_NUMBER} is verified. Copies 2-${REQUESTED_COPY_COUNT} remain disabled. Journal: ${fileURLToPath(JOURNAL_PATH)}\n`
    );
  }
} finally {
  wallet = null;
  await Promise.all(quorumEntries.map((entry) => entry.provider.destroy()));
}

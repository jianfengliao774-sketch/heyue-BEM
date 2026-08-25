import { readKeystoreAddress } from "./keystore.mjs";
import { keccak256 } from "ethers";
import {
  ACTIVE_COPY_NUMBER,
  ACTIVE_TARGETS,
  NETLIST,
  OPERATION_ID,
  RECEIPT_CONFIRMATIONS,
  REQUESTED_COPY_COUNT
} from "./constants.mjs";
import {
  assertNoCrossIntentReuse,
  assertNoSiblingOperationConflict,
  assertOperationRecords,
  appendJournal,
  journalKey,
  latestRecord,
  legacyJournalKey,
  readJournal,
  recordsFor
} from "./journal.mjs";
import { assertRecentBlockQuorum, createQuorumProviders } from "./provider.mjs";
import { assertPreflightConsensus, printPreflight, runPreflight } from "./preflight.mjs";
import { verifyTapeoutReceipt } from "./verification.mjs";
import { installSafeErrorHandlers } from "./errors.mjs";
import { getReceiptConsensus, waitForReceiptConsensus } from "./receipt-quorum.mjs";
import {
  PLAN_DIGEST,
  assertExecutionPlan,
  operationJournalContext
} from "./execution-plan.mjs";

installSafeErrorHandlers();

if (process.env.TAPEOUT_EXCLUSIVE_LOCK_HELD !== "1") {
  throw new Error("Run preview.ps1 so the exclusive transaction lock and ACL checks are enforced");
}
assertExecutionPlan();

function matchingPrepared(records, phase, hashField, hash) {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record.phase === phase && record[hashField]?.toLowerCase() === hash.toLowerCase()) return record;
  }
  return null;
}

const walletAddress = await readKeystoreAddress();
const quorum = await createQuorumProviders({ minTrustGroups: 2 });
const quorumEntries = quorum.providers;
const provider = quorumEntries[0].provider;
try {
  process.stdout.write(
    `Operation: TapeOut copy ${ACTIVE_COPY_NUMBER} of ${REQUESTED_COPY_COUNT} (${OPERATION_ID})\n` +
      `Plan digest: ${PLAN_DIGEST}\n`
  );
  const anchor = await assertRecentBlockQuorum(quorumEntries);
  process.stdout.write(
    `Verified RPC quorum: ${quorumEntries.map((entry) => `${entry.trustGroup} ${entry.rpcUrl}`).join(" + ")}; ` +
      `common block ${anchor.commonBlockNumber}\n`
  );
  const events = await readJournal();
  assertNoCrossIntentReuse(events);
  const pendingTargets = [];
  const pendingTransactions = [];
  for (const target of ACTIVE_TARGETS) {
    const netlistHash = keccak256(NETLIST);
    const legacyKey = legacyJournalKey(walletAddress, target.circuits, netlistHash);
    if (recordsFor(events, legacyKey).length > 0) {
      pendingTransactions.push(
        `${target.label} has legacy journal records; audit/migrate them before copy ${ACTIVE_COPY_NUMBER}`
      );
      continue;
    }
    const key = journalKey(
      walletAddress,
      target.circuits,
      netlistHash,
      OPERATION_ID,
      ACTIVE_COPY_NUMBER
    );
    const records = recordsFor(events, key);
    const journalContext = operationJournalContext(walletAddress, target);
    assertNoSiblingOperationConflict(events, key, journalContext);
    assertOperationRecords(records, { key, ...journalContext });
    const verified = latestRecord(records, ["verified"]);
    if (verified) {
      process.stdout.write(`Journal: ${target.label} already verified as circuit #${verified.circuitId}; skipping it.\n`);
      continue;
    }
    const tapeoutState = latestRecord(records, ["tapeout_prepared", "tapeout_sent", "tapeout_failed"]);
    if (tapeoutState?.phase === "tapeout_failed") {
      pendingTransactions.push(
        `${target.label} copy ${ACTIVE_COPY_NUMBER} has a confirmed failed tapeout; a reviewed new operation id is required`
      );
      continue;
    }
    if (tapeoutState && tapeoutState.phase !== "tapeout_failed") {
      const receipt = await getReceiptConsensus(quorumEntries, tapeoutState.tapeoutTxHash);
      if (!receipt) {
        const prepared = matchingPrepared(
          records,
          "tapeout_prepared",
          "tapeoutTxHash",
          tapeoutState.tapeoutTxHash
        );
        if (!prepared?.transaction) {
          pendingTransactions.push(`${target.label} tapeout ${tapeoutState.tapeoutTxHash} (no recovery manifest)`);
          continue;
        }
        process.stdout.write(
          `RECOVERABLE: ${target.label} tapeout ${tapeoutState.tapeoutTxHash}; only this exact hash may be rebroadcast.\n`
        );
        pendingTargets.push(target);
        continue;
      }
      if (receipt.status === 1) {
        process.stdout.write(`Chain: ${target.label} tapeout ${receipt.hash} is mined; verifying it now.\n`);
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
          expectedAuthor: walletAddress,
          journalContext
        });
        continue;
      }
      const confirmedFailedReceipt = await waitForReceiptConsensus(
        quorumEntries,
        receipt.hash,
        RECEIPT_CONFIRMATIONS
      );
      if (confirmedFailedReceipt.status !== 0) {
        throw new Error(`${target.label} tapeout receipt status changed during confirmation`);
      }
      await appendJournal({
        key,
        ...journalContext,
        phase: "tapeout_failed",
        tapeoutTxHash: confirmedFailedReceipt.hash
      });
      pendingTransactions.push(
        `${target.label} copy ${ACTIVE_COPY_NUMBER} tapeout failed after ${RECEIPT_CONFIRMATIONS} confirmations; a reviewed new operation id is required`
      );
      continue;
    }
    const commitState = latestRecord(records, ["commit_prepared", "commit_sent", "commit_failed"]);
    if (commitState?.phase === "commit_failed") {
      pendingTransactions.push(
        `${target.label} copy ${ACTIVE_COPY_NUMBER} has a confirmed failed commit; a reviewed new operation id is required`
      );
      continue;
    }
    const commitMined = latestRecord(records, ["commit_mined"]);
    if (commitState && commitState.phase !== "commit_failed" && !commitMined) {
      const receipt = await getReceiptConsensus(quorumEntries, commitState.commitTxHash);
      if (!receipt) {
        const prepared = matchingPrepared(records, "commit_prepared", "commitTxHash", commitState.commitTxHash);
        if (!prepared?.transaction) {
          pendingTransactions.push(`${target.label} commit ${commitState.commitTxHash} (no recovery manifest)`);
          continue;
        }
        process.stdout.write(
          `RECOVERABLE: ${target.label} commit ${commitState.commitTxHash}; only this exact hash may be rebroadcast.\n`
        );
        pendingTargets.push(target);
        continue;
      }
      const confirmedReceipt = await waitForReceiptConsensus(
        quorumEntries,
        receipt.hash,
        RECEIPT_CONFIRMATIONS
      );
      if (confirmedReceipt.status === 0) {
        await appendJournal({
          key,
          ...journalContext,
          phase: "commit_failed",
          commitTxHash: confirmedReceipt.hash
        });
        pendingTransactions.push(
          `${target.label} copy ${ACTIVE_COPY_NUMBER} commit failed after ${RECEIPT_CONFIRMATIONS} confirmations; a reviewed new operation id is required`
        );
        continue;
      }
    }
    pendingTargets.push(target);
  }
  if (pendingTransactions.length > 0) {
    for (const item of pendingTransactions) process.stdout.write(`BLOCKED: pending transaction ${item}\n`);
    process.stdout.write("Result: NOT READY / NO TRANSACTION SENT\n");
    process.exitCode = 2;
  } else if (pendingTargets.length === 0) {
    process.stdout.write(
      `Result: TAPEOUT COPY ${ACTIVE_COPY_NUMBER} ALREADY MINED OR VERIFIED / NO TRANSACTION NEEDED\n`
    );
    process.exitCode = 3;
  } else {
    const reports = await Promise.all(
      quorumEntries.map((entry) => runPreflight(entry.provider, walletAddress, { targets: pendingTargets }))
    );
    assertPreflightConsensus(reports);
    await assertRecentBlockQuorum(quorumEntries);
    printPreflight(reports[0]);
    if (reports.some((report) => !report.ready)) process.exitCode = 2;
  }
} finally {
  await Promise.all(quorumEntries.map((entry) => entry.provider.destroy()));
}

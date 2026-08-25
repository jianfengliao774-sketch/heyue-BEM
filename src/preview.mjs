import { readKeystoreAddress } from "./keystore.mjs";
import { keccak256 } from "ethers";
import { NETLIST, TARGETS } from "./constants.mjs";
import { RECEIPT_CONFIRMATIONS } from "./constants.mjs";
import { journalKey, latestRecord, readJournal, recordsFor } from "./journal.mjs";
import { assertRecentBlockQuorum, createQuorumProviders } from "./provider.mjs";
import { assertPreflightConsensus, printPreflight, runPreflight } from "./preflight.mjs";
import { verifyTapeoutReceipt } from "./verification.mjs";
import { installSafeErrorHandlers } from "./errors.mjs";
import { getReceiptConsensus, waitForReceiptConsensus } from "./receipt-quorum.mjs";

installSafeErrorHandlers();

if (process.env.TAPEOUT_EXCLUSIVE_LOCK_HELD !== "1") {
  throw new Error("Run preview.ps1 so the exclusive transaction lock and ACL checks are enforced");
}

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
  const anchor = await assertRecentBlockQuorum(quorumEntries);
  process.stdout.write(
    `Verified RPC quorum: ${quorumEntries.map((entry) => `${entry.trustGroup} ${entry.rpcUrl}`).join(" + ")}; ` +
      `common block ${anchor.commonBlockNumber}\n`
  );
  const events = await readJournal();
  const pendingTargets = [];
  const pendingTransactions = [];
  for (const target of TARGETS) {
    const key = journalKey(walletAddress, target.circuits, keccak256(NETLIST));
    const records = recordsFor(events, key);
    const verified = latestRecord(records, ["verified"]);
    if (verified) {
      process.stdout.write(`Journal: ${target.label} already verified as circuit #${verified.circuitId}; skipping it.\n`);
      continue;
    }
    const tapeoutState = latestRecord(records, ["tapeout_prepared", "tapeout_sent", "tapeout_failed"]);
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
          expectedAuthor: walletAddress
        });
        continue;
      }
    }
    const commitState = latestRecord(records, ["commit_prepared", "commit_sent", "commit_failed"]);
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
    }
    pendingTargets.push(target);
  }
  if (pendingTransactions.length > 0) {
    for (const item of pendingTransactions) process.stdout.write(`BLOCKED: pending transaction ${item}\n`);
    process.stdout.write("Result: NOT READY / NO TRANSACTION SENT\n");
    process.exitCode = 2;
  } else if (pendingTargets.length === 0) {
    process.stdout.write("Result: ALL TARGETS ALREADY MINED OR VERIFIED / NO TRANSACTION NEEDED\n");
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

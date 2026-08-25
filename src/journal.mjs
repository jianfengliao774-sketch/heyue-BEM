import { lstat, open, readFile } from "node:fs/promises";
import { DATA_DIRECTORY_URL, JOURNAL_PATH } from "./constants.mjs";
import { assertRegularFile, ensurePrivateDirectory } from "./keystore.mjs";

export async function readJournal() {
  await assertRegularFile(JOURNAL_PATH, "Transaction journal");

  const text = await readFile(JOURNAL_PATH, "utf8");
  if (!text.trim()) return [];
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`Transaction journal has invalid JSON on line ${index + 1}`);
      }
    });
}

export async function appendJournal(event) {
  await ensurePrivateDirectory(DATA_DIRECTORY_URL);
  const pathInfo = await lstat(JOURNAL_PATH);
  if (!pathInfo.isFile() || pathInfo.isSymbolicLink()) {
    throw new Error("Transaction journal must be a regular file and not a symbolic link");
  }
  const record = { ...event, version: 2, at: new Date().toISOString() };
  const encoded = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  const handle = await open(JOURNAL_PATH, "r+");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Transaction journal handle is not a regular file");
    let written = 0;
    while (written < encoded.length) {
      const result = await handle.write(
        encoded,
        written,
        encoded.length - written,
        info.size + written
      );
      if (result.bytesWritten <= 0) throw new Error("Could not append the transaction journal");
      written += result.bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function legacyJournalKey(wallet, circuits, netlistHash) {
  return `${wallet.toLowerCase()}:${circuits.toLowerCase()}:${netlistHash.toLowerCase()}`;
}

export function journalKey(wallet, circuits, netlistHash, operationId, copyNumber) {
  if (typeof operationId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(operationId)) {
    throw new Error("A valid operation id is required for the transaction journal");
  }
  if (!Number.isSafeInteger(copyNumber) || copyNumber < 1) {
    throw new Error("A positive integer copy number is required for the transaction journal");
  }
  return `v2:${operationId}:copy-${copyNumber}:${wallet.toLowerCase()}:${circuits.toLowerCase()}:${netlistHash.toLowerCase()}`;
}

export function recordsFor(events, key) {
  return events.filter((event) => event.key === key);
}

export function latestRecord(records, phases) {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (phases.includes(records[index].phase)) return records[index];
  }
  return null;
}

export function assertOperationRecords(records, expected) {
  if (!Array.isArray(records)) throw new Error("Operation journal records must be an array");
  const allowedPhases = new Set([
    "commit_prepared",
    "commit_sent",
    "commit_mined",
    "commit_failed",
    "tapeout_prepared",
    "tapeout_sent",
    "tapeout_failed",
    "verified"
  ]);
  const commitHashes = new Set();
  const tapeoutHashes = new Set();
  let terminalVerified = false;
  for (const record of records) {
    if (terminalVerified) throw new Error("Transaction journal contains records after terminal verification");
    if (record.version !== 2) throw new Error("Current operation contains a non-v2 journal record");
    for (const [field, value] of Object.entries(expected)) {
      if (record[field] !== value) throw new Error(`Journal context mismatch at ${field}`);
    }
    if (!allowedPhases.has(record.phase)) throw new Error(`Unknown journal phase ${record.phase}`);
    for (const field of ["commitTxHash", "tapeoutTxHash"]) {
      if (record[field] !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(record[field])) {
        throw new Error(`Invalid ${field} in transaction journal`);
      }
    }
    if (record.commitTxHash) commitHashes.add(record.commitTxHash.toLowerCase());
    if (record.tapeoutTxHash) tapeoutHashes.add(record.tapeoutTxHash.toLowerCase());
    if (commitHashes.size > 1) throw new Error("One operation cannot contain multiple commit transaction hashes");
    if (tapeoutHashes.size > 1) throw new Error("One operation cannot contain multiple tapeout transaction hashes");
    if (record.phase === "verified") terminalVerified = true;
  }
}

export function assertNoCrossIntentReuse(events) {
  const seenTransactions = new Map();
  const seenCircuits = new Map();
  for (const event of events) {
    for (const field of ["commitTxHash", "tapeoutTxHash"]) {
      if (!event[field]) continue;
      const hash = String(event[field]).toLowerCase();
      const prior = seenTransactions.get(hash);
      if (prior && prior !== event.key) {
        throw new Error(`Transaction ${hash} appears in more than one journal intent`);
      }
      seenTransactions.set(hash, event.key);
    }
    if (event.phase === "verified" && event.circuitId !== undefined) {
      const circuit = `${String(event.circuits).toLowerCase()}:${event.circuitId}`;
      const prior = seenCircuits.get(circuit);
      if (prior && prior !== event.key) {
        throw new Error(`Circuit ${circuit} appears in more than one journal intent`);
      }
      seenCircuits.set(circuit, event.key);
    }
  }
}

export function assertNoSiblingOperationConflict(events, currentKey, currentContext) {
  const siblingGroups = new Map();
  for (const event of events) {
    if (event.key === currentKey || event.version !== 2) continue;
    const sameWallet = String(event.wallet).toLowerCase() === currentContext.wallet.toLowerCase();
    const sameCircuits = String(event.circuits).toLowerCase() === currentContext.circuits.toLowerCase();
    const sameNetlist = String(event.netlistHash).toLowerCase() === currentContext.netlistHash.toLowerCase();
    if (sameWallet && sameCircuits && sameNetlist) {
      const group = siblingGroups.get(event.key) ?? [];
      group.push(event);
      siblingGroups.set(event.key, group);
    }
  }
  const verifiedPredecessors = new Map();
  for (const [siblingKey, records] of siblingGroups) {
    const copyNumbers = new Set(records.map((record) => record.copyNumber));
    const campaigns = new Set(records.map((record) => record.campaignId));
    if (copyNumbers.size !== 1 || campaigns.size !== 1) {
      throw new Error(`Sibling operation ${siblingKey} has inconsistent context`);
    }
    const [copyNumber] = copyNumbers;
    const [campaignId] = campaigns;
    const latest = records[records.length - 1];
    if (
      campaignId !== currentContext.campaignId ||
      !Number.isSafeInteger(copyNumber) ||
      copyNumber >= currentContext.copyNumber ||
      latest.phase !== "verified" ||
      verifiedPredecessors.has(copyNumber)
    ) {
      throw new Error(
        `Another operation (${latest.operationId ?? siblingKey}) conflicts with the current copy`
      );
    }
    verifiedPredecessors.set(copyNumber, siblingKey);
  }
  for (let copyNumber = 1; copyNumber < currentContext.copyNumber; copyNumber += 1) {
    if (!verifiedPredecessors.has(copyNumber)) {
      throw new Error(`Required verified predecessor copy ${copyNumber} is missing`);
    }
  }
}

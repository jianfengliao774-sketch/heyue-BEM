import { lstat, open, readFile } from "node:fs/promises";
import { JOURNAL_PATH } from "./constants.mjs";
import { assertRegularFile, ensurePrivateDirectory } from "./keystore.mjs";

export async function readJournal() {
  try {
    await assertRegularFile(JOURNAL_PATH, "Transaction journal");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return [];
    throw error;
  }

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
  await ensurePrivateDirectory(new URL("../secrets/", import.meta.url));
  try {
    const info = await lstat(JOURNAL_PATH);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("Transaction journal must be a regular file and not a symbolic link");
    }
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error;
  }
  const record = { ...event, version: 1, at: new Date().toISOString() };
  const handle = await open(JOURNAL_PATH, "a", 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Transaction journal handle is not a regular file");
    await handle.writeFile(`${JSON.stringify(record)}\n`, { encoding: "utf8" });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function journalKey(wallet, circuits, netlistHash) {
  return `${wallet.toLowerCase()}:${circuits.toLowerCase()}:${netlistHash.toLowerCase()}`;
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

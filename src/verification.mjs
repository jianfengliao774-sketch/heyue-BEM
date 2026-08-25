import { Contract, getAddress, keccak256 } from "ethers";
import { circuitsInterface } from "./abi.mjs";
import { NETLIST, N_IN, N_OUT, RECEIPT_CONFIRMATIONS } from "./constants.mjs";
import { appendJournal } from "./journal.mjs";

export async function verifyTapeoutReceipt({
  provider,
  auditProviders = [],
  target,
  receipt,
  key,
  expectedAuthor
}) {
  if (!Array.isArray(auditProviders) || auditProviders.length < 1) {
    throw new Error("Tapeout verification requires at least two independent RPC providers");
  }
  if (!receipt || receipt.status !== 1) throw new Error(`Tapeout transaction failed for ${target.label}`);
  if (getAddress(receipt.from) !== getAddress(expectedAuthor)) {
    throw new Error(`Tapeout receipt sender mismatch in ${receipt.hash}`);
  }
  if (!receipt.to || getAddress(receipt.to) !== getAddress(target.circuits)) {
    throw new Error(`Tapeout receipt target mismatch in ${receipt.hash}`);
  }
  if ((await receipt.confirmations()) < RECEIPT_CONFIRMATIONS) {
    throw new Error(`Tapeout receipt for ${target.label} is not yet ${RECEIPT_CONFIRMATIONS}-confirmed`);
  }

  let circuitId = null;
  let author = null;
  for (const log of receipt.logs) {
    try {
      if (getAddress(log.address) !== getAddress(target.circuits)) continue;
      const parsed = circuitsInterface.parseLog(log);
      if (parsed?.name === "TapedOut") {
        circuitId = parsed.args.circuitId;
        author = parsed.args.author;
        break;
      }
    } catch {
      // Logs from other contracts in the receipt are expected.
    }
  }
  if (circuitId === null) throw new Error(`No TapedOut event found in ${receipt.hash}`);
  if (getAddress(author) !== getAddress(expectedAuthor)) {
    throw new Error(`TapedOut author mismatch in ${receipt.hash}`);
  }

  const states = await Promise.all(
    [provider, ...auditProviders].map(async (stateProvider) => {
      const cpu = new Contract(target.circuits, circuitsInterface, stateProvider);
      const [owner, storedNetlist, info] = await Promise.all([
        cpu.ownerOf(circuitId, { blockTag: receipt.blockNumber }),
        cpu.netlist(circuitId, { blockTag: receipt.blockNumber }),
        cpu.circuitInfo(circuitId, { blockTag: receipt.blockNumber })
      ]);
      return { owner, storedNetlist, info };
    })
  );
  const snapshots = states.map(({ owner, storedNetlist, info }) => JSON.stringify({
    owner: getAddress(owner),
    netlistHash: keccak256(storedNetlist),
    nIn: info.nIn.toString(),
    nOut: info.nOut.toString(),
    nState: info.nState.toString(),
    gateCount: info.gateCount.toString()
  }));
  if (snapshots.some((snapshot) => snapshot !== snapshots[0])) {
    throw new Error(`Independent RPCs disagree on minted circuit #${circuitId}`);
  }
  const { owner, storedNetlist, info } = states[0];
  if (getAddress(owner) !== getAddress(expectedAuthor)) throw new Error("Minted circuit owner mismatch");
  if (keccak256(storedNetlist) !== keccak256(NETLIST)) throw new Error("Stored netlist hash mismatch");
  if (info.nIn !== BigInt(N_IN) || info.nOut !== BigInt(N_OUT) || info.nState !== 9n || info.gateCount !== 10n) {
    throw new Error(
      `Stored circuit metadata mismatch: nIn=${info.nIn}, nOut=${info.nOut}, nState=${info.nState}, gateCount=${info.gateCount}`
    );
  }

  await appendJournal({
    key,
    target: target.key,
    phase: "verified",
    tapeoutTxHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    circuitId: circuitId.toString()
  });
  process.stdout.write(`VERIFIED ${target.label}: circuit #${circuitId}, tx ${receipt.hash}\n`);
  process.stdout.write(`https://bscscan.com/tx/${receipt.hash}\n`);
  return circuitId;
}

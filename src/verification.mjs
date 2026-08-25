import { Contract, getAddress, keccak256 } from "ethers";
import { circuitsInterface, transistorsInterface } from "./abi.mjs";
import { NETLIST, N_IN, N_OUT, RECEIPT_CONFIRMATIONS } from "./constants.mjs";
import { appendJournal } from "./journal.mjs";

export function assertTapeoutTransaction(transaction, target, expectedAuthor) {
  if (!transaction) throw new Error("Tapeout transaction is missing");
  const expectedCalldata = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);
  if (getAddress(transaction.from) !== getAddress(expectedAuthor)) {
    throw new Error(`Tapeout transaction sender mismatch in ${transaction.hash}`);
  }
  if (!transaction.to || getAddress(transaction.to) !== getAddress(target.circuits)) {
    throw new Error(`Tapeout transaction target mismatch in ${transaction.hash}`);
  }
  if (transaction.value !== 0n) throw new Error(`Tapeout transaction ${transaction.hash} sent nonzero BNB`);
  if (transaction.data.toLowerCase() !== expectedCalldata.toLowerCase()) {
    throw new Error(`Tapeout transaction calldata mismatch in ${transaction.hash}`);
  }
}

export function extractSingleTapedOutEvent(receipt, target, expectedAuthor) {
  const events = [];
  for (const log of receipt.logs) {
    try {
      if (getAddress(log.address) !== getAddress(target.circuits)) continue;
      const parsed = circuitsInterface.parseLog(log);
      if (parsed?.name === "TapedOut") events.push(parsed);
    } catch {
      // Logs from other contracts in the receipt are expected.
    }
  }
  if (events.length !== 1) {
    throw new Error(`Expected exactly one TapedOut event in ${receipt.hash}; found ${events.length}`);
  }
  const [{ args }] = events;
  if (getAddress(args.author) !== getAddress(expectedAuthor)) {
    throw new Error(`TapedOut author mismatch in ${receipt.hash}`);
  }
  if (args.gateCount !== 10n || args.nState !== 9n) {
    throw new Error(`TapedOut metadata mismatch in ${receipt.hash}`);
  }
  return { circuitId: args.circuitId, author: args.author };
}

export function assertExactBurnDelta({ nandBefore, nandAfter, latchBefore, latchAfter }) {
  if (nandBefore - nandAfter !== 1n || latchBefore - latchAfter !== 9n) {
    throw new Error(
      `Unexpected transistor balance delta: NAND ${nandBefore}->${nandAfter}, LATCH ${latchBefore}->${latchAfter}`
    );
  }
}

export async function verifyTapeoutReceipt({
  provider,
  auditProviders = [],
  target,
  receipt,
  key,
  expectedAuthor,
  journalContext
}) {
  if (!Array.isArray(auditProviders) || auditProviders.length < 1) {
    throw new Error("Tapeout verification requires at least two independent RPC providers");
  }
  if (!journalContext || typeof journalContext !== "object") {
    throw new Error("Tapeout verification requires the immutable operation journal context");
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

  const providers = [provider, ...auditProviders];
  const transactions = await Promise.all(
    providers.map((transactionProvider) => transactionProvider.getTransaction(receipt.hash))
  );
  if (transactions.some((transaction) => !transaction)) {
    throw new Error(`Independent RPC did not return tapeout transaction ${receipt.hash}`);
  }
  const transactionSnapshots = transactions.map((transaction) => JSON.stringify({
    hash: transaction.hash.toLowerCase(),
    from: getAddress(transaction.from),
    to: transaction.to ? getAddress(transaction.to) : null,
    data: transaction.data.toLowerCase(),
    value: transaction.value.toString(),
    chainId: transaction.chainId.toString()
  }));
  if (transactionSnapshots.some((snapshot) => snapshot !== transactionSnapshots[0])) {
    throw new Error(`Independent RPCs disagree on tapeout transaction ${receipt.hash}`);
  }
  const transaction = transactions[0];
  assertTapeoutTransaction(transaction, target, expectedAuthor);
  const { circuitId } = extractSingleTapedOutEvent(receipt, target, expectedAuthor);

  const states = await Promise.all(
    providers.map(async (stateProvider) => {
      const cpu = new Contract(target.circuits, circuitsInterface, stateProvider);
      const parts = new Contract(target.transistors, transistorsInterface, stateProvider);
      const [owner, storedNetlist, info, nandBefore, nandAfter, latchBefore, latchAfter] = await Promise.all([
        cpu.ownerOf(circuitId, { blockTag: receipt.blockNumber }),
        cpu.netlist(circuitId, { blockTag: receipt.blockNumber }),
        cpu.circuitInfo(circuitId, { blockTag: receipt.blockNumber }),
        parts.balanceOf(expectedAuthor, 0n, { blockTag: receipt.blockNumber - 1 }),
        parts.balanceOf(expectedAuthor, 0n, { blockTag: receipt.blockNumber }),
        parts.balanceOf(expectedAuthor, 1n, { blockTag: receipt.blockNumber - 1 }),
        parts.balanceOf(expectedAuthor, 1n, { blockTag: receipt.blockNumber })
      ]);
      return { owner, storedNetlist, info, nandBefore, nandAfter, latchBefore, latchAfter };
    })
  );
  const snapshots = states.map(({ owner, storedNetlist, info, nandBefore, nandAfter, latchBefore, latchAfter }) => JSON.stringify({
    owner: getAddress(owner),
    netlistHash: keccak256(storedNetlist),
    nIn: info.nIn.toString(),
    nOut: info.nOut.toString(),
    nState: info.nState.toString(),
    gateCount: info.gateCount.toString(),
    nandBefore: nandBefore.toString(),
    nandAfter: nandAfter.toString(),
    latchBefore: latchBefore.toString(),
    latchAfter: latchAfter.toString()
  }));
  if (snapshots.some((snapshot) => snapshot !== snapshots[0])) {
    throw new Error(`Independent RPCs disagree on minted circuit #${circuitId}`);
  }
  const { owner, storedNetlist, info, nandBefore, nandAfter, latchBefore, latchAfter } = states[0];
  if (getAddress(owner) !== getAddress(expectedAuthor)) throw new Error("Minted circuit owner mismatch");
  if (keccak256(storedNetlist) !== keccak256(NETLIST)) throw new Error("Stored netlist hash mismatch");
  if (info.nIn !== BigInt(N_IN) || info.nOut !== BigInt(N_OUT) || info.nState !== 9n || info.gateCount !== 10n) {
    throw new Error(
      `Stored circuit metadata mismatch: nIn=${info.nIn}, nOut=${info.nOut}, nState=${info.nState}, gateCount=${info.gateCount}`
    );
  }
  assertExactBurnDelta({ nandBefore, nandAfter, latchBefore, latchAfter });

  await appendJournal({
    key,
    ...journalContext,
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

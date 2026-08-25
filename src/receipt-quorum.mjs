function normalizedReceipt(receipt) {
  return {
    hash: receipt.hash.toLowerCase(),
    blockHash: receipt.blockHash.toLowerCase(),
    blockNumber: receipt.blockNumber,
    from: receipt.from.toLowerCase(),
    to: receipt.to?.toLowerCase() ?? null,
    status: receipt.status,
    logs: receipt.logs.map((log) => ({
      index: log.index,
      address: log.address.toLowerCase(),
      data: log.data.toLowerCase(),
      topics: log.topics.map((topic) => topic.toLowerCase())
    }))
  };
}

function entries(input) {
  if (!Array.isArray(input) || input.length < 2) {
    throw new Error("Receipt consensus requires at least two RPC entries");
  }
  return input.map((entry) => ({
    provider: entry.provider ?? entry,
    trustGroup: String(entry.trustGroup ?? "unknown")
  }));
}

export function assertReceiptConsensus(receipts, expectedHash) {
  if (!Array.isArray(receipts) || receipts.length < 2) {
    throw new Error("Receipt consensus requires at least two receipt results");
  }
  const present = receipts.filter(Boolean);
  if (present.length === 0) return null;
  if (present.length !== receipts.length) {
    throw new Error(`Independent RPCs disagree whether transaction ${expectedHash} is mined`);
  }
  const snapshots = receipts.map(normalizedReceipt);
  const expected = JSON.stringify(snapshots[0]);
  if (snapshots[0].hash !== expectedHash.toLowerCase()) {
    throw new Error(`Receipt hash does not match expected transaction ${expectedHash}`);
  }
  for (let index = 1; index < snapshots.length; index += 1) {
    if (JSON.stringify(snapshots[index]) !== expected) {
      throw new Error(`Independent RPC receipt mismatch for transaction ${expectedHash}`);
    }
  }
  return receipts[0];
}

export async function getReceiptConsensus(input, txHash) {
  const values = entries(input);
  const receipts = await Promise.all(values.map((entry) => entry.provider.getTransactionReceipt(txHash)));
  return assertReceiptConsensus(receipts, txHash);
}

export async function waitForReceiptConsensus(input, txHash, confirmations, timeoutMs = 180_000) {
  const values = entries(input);
  const deadline = Date.now() + timeoutMs;
  let sawPartial = false;
  while (Date.now() < deadline) {
    const receipts = await Promise.all(values.map((entry) => entry.provider.getTransactionReceipt(txHash)));
    const present = receipts.filter(Boolean);
    if (present.length === receipts.length) {
      const receipt = assertReceiptConsensus(receipts, txHash);
      const counts = await Promise.all(receipts.map((item) => item.confirmations()));
      if (counts.every((count) => count >= confirmations)) return receipt;
    } else if (present.length > 0) {
      sawPartial = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const suffix = sawPartial ? " (RPCs did not converge)" : "";
  throw new Error(`Timed out waiting for quorum receipt ${txHash}${suffix}; do not create a replacement transaction`);
}

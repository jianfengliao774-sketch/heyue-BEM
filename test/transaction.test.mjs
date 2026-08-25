import test from "node:test";
import assert from "node:assert/strict";
import { Transaction, Wallet, keccak256 } from "ethers";
import {
  assertAllowedSignedTransaction,
  reproducePreparedTransaction,
  transactionManifest
} from "../src/transaction.mjs";

const wallet = new Wallet(`0x${"11".repeat(32)}`);
const to = "0x0000000000000000000000000000000000001234";
const data = "0x7bd3ac1d00";

async function fixture() {
  const raw = await wallet.signTransaction({
    type: 2,
    chainId: 56n,
    nonce: 7,
    to,
    data,
    value: 0n,
    gasLimit: 300_000n,
    maxFeePerGas: 3_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    accessList: []
  });
  const decoded = Transaction.from(raw);
  const hash = keccak256(raw);
  return { raw, decoded, hash, prepared: { transaction: transactionManifest(decoded, hash) } };
}

test("a prepared EIP-1559 transaction reproduces the exact signed hash", async () => {
  const { raw, decoded, hash, prepared } = await fixture();
  assertAllowedSignedTransaction(decoded, { label: "test", walletAddress: wallet.address, to, data, value: 0n });
  const reproduced = await reproducePreparedTransaction({
    wallet,
    prepared,
    expectedHash: hash,
    label: "test",
    to,
    data,
    value: 0n
  });
  assert.equal(reproduced.signed, raw);
  assert.equal(reproduced.recoveredHash, hash);
});

test("the legacy BSC transaction format reproduces the exact prepared hash", async () => {
  const raw = await wallet.signTransaction({
    type: 0,
    chainId: 56n,
    nonce: 8,
    to,
    data,
    value: 0n,
    gasLimit: 300_000n,
    gasPrice: 50_000_000n
  });
  const decoded = Transaction.from(raw);
  const hash = keccak256(raw);
  const prepared = { transaction: transactionManifest(decoded, hash) };
  const reproduced = await reproducePreparedTransaction({
    wallet,
    prepared,
    expectedHash: hash,
    label: "legacy-test",
    to,
    data,
    value: 0n
  });
  assert.equal(reproduced.signed, raw);
  assert.equal(reproduced.recoveredHash, hash);
});

test("tampered prepared fields fail closed instead of creating a replacement", async () => {
  const { hash, prepared } = await fixture();
  prepared.transaction.nonce += 1;
  await assert.rejects(
    reproducePreparedTransaction({ wallet, prepared, expectedHash: hash, label: "test", to, data, value: 0n }),
    /could not reproduce prepared hash/
  );
});

test("a prepared transaction cannot be redirected to different calldata", async () => {
  const { hash, prepared } = await fixture();
  await assert.rejects(
    reproducePreparedTransaction({
      wallet,
      prepared,
      expectedHash: hash,
      label: "test",
      to,
      data: "0xdeadbeef",
      value: 0n
    }),
    /signed calldata mismatch/
  );
});

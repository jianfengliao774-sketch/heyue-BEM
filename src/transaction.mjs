import { Transaction, getAddress, keccak256 } from "ethers";
import { CHAIN_ID, MAX_FEE_PER_GAS, MAX_GAS_PER_TRANSACTION } from "./constants.mjs";

function sameAddress(a, b) {
  return getAddress(a) === getAddress(b);
}

function decimal(value, label) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`Prepared transaction has invalid ${label}`);
  }
  return BigInt(value);
}

export function assertAllowedSignedTransaction(decoded, { label, walletAddress, to, data, value }) {
  const decodedFee = decoded.maxFeePerGas ?? decoded.gasPrice;
  if (decoded.chainId !== CHAIN_ID) throw new Error(`${label} signed chainId mismatch`);
  if (!decoded.to || !sameAddress(decoded.to, to)) throw new Error(`${label} signed target mismatch`);
  if (!decoded.from || !sameAddress(decoded.from, walletAddress)) throw new Error(`${label} recovered signer mismatch`);
  if (decoded.data.toLowerCase() !== data.toLowerCase()) throw new Error(`${label} signed calldata mismatch`);
  if (decoded.value !== value) throw new Error(`${label} signed value mismatch`);
  if (decoded.gasLimit > MAX_GAS_PER_TRANSACTION) throw new Error(`${label} signed gas limit exceeds cap`);
  if (decodedFee === null || decodedFee > MAX_FEE_PER_GAS) throw new Error(`${label} signed gas fee exceeds cap`);
  if (![0, 2].includes(decoded.type)) throw new Error(`${label} transaction type ${decoded.type} is not allowed`);
}

export function transactionManifest(decoded, txHash) {
  return {
    txHash,
    type: decoded.type,
    nonce: decoded.nonce,
    chainId: decoded.chainId.toString(),
    to: decoded.to,
    data: decoded.data,
    value: decoded.value.toString(),
    gasLimit: decoded.gasLimit.toString(),
    gasPrice: decoded.gasPrice?.toString() ?? null,
    maxFeePerGas: decoded.maxFeePerGas?.toString() ?? null,
    maxPriorityFeePerGas: decoded.maxPriorityFeePerGas?.toString() ?? null,
    accessList: decoded.accessList ?? []
  };
}

export function transactionFromManifest(manifest, label = "Transaction") {
  if (!manifest || typeof manifest !== "object") {
    throw new Error(`${label} has no durable transaction manifest; refusing to create a replacement`);
  }
  if (!Number.isSafeInteger(manifest.nonce) || manifest.nonce < 0) {
    throw new Error(`${label} prepared nonce is invalid`);
  }
  if (![0, 2].includes(manifest.type)) throw new Error(`${label} prepared transaction type is not allowed`);

  const transaction = {
    type: manifest.type,
    nonce: manifest.nonce,
    chainId: decimal(manifest.chainId, "chainId"),
    to: getAddress(manifest.to),
    data: manifest.data,
    value: decimal(manifest.value, "value"),
    gasLimit: decimal(manifest.gasLimit, "gasLimit")
  };
  if (manifest.type === 0) {
    transaction.gasPrice = decimal(manifest.gasPrice, "gasPrice");
    if (manifest.maxFeePerGas !== null || manifest.maxPriorityFeePerGas !== null) {
      throw new Error(`${label} legacy manifest unexpectedly contains EIP-1559 fees`);
    }
  } else {
    transaction.maxFeePerGas = decimal(manifest.maxFeePerGas, "maxFeePerGas");
    transaction.maxPriorityFeePerGas = decimal(manifest.maxPriorityFeePerGas, "maxPriorityFeePerGas");
    transaction.accessList = Array.isArray(manifest.accessList) ? manifest.accessList : [];
    if (manifest.gasPrice !== null) throw new Error(`${label} EIP-1559 manifest unexpectedly contains gasPrice`);
  }
  return transaction;
}

export async function reproducePreparedTransaction({
  wallet,
  prepared,
  expectedHash,
  label,
  to,
  data,
  value = 0n
}) {
  const manifest = prepared?.transaction;
  if (typeof manifest?.txHash !== "string" || manifest.txHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error(`${label} prepared manifest hash mismatch`);
  }
  const transaction = transactionFromManifest(manifest, label);
  const signed = await wallet.signTransaction(transaction);
  const decoded = Transaction.from(signed);
  assertAllowedSignedTransaction(decoded, { label, walletAddress: wallet.address, to, data, value });
  const recoveredHash = keccak256(signed);
  if (recoveredHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error(`${label} could not reproduce prepared hash ${expectedHash}; refusing any replacement`);
  }
  return { signed, decoded, recoveredHash };
}

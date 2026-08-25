import { lstat, mkdir, readFile } from "node:fs/promises";
import { getAddress } from "ethers";
import { KEYSTORE_PATH } from "./constants.mjs";

export async function assertRegularFile(path, label) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file and must not be a symbolic link`);
  }
  if (info.size > 1_048_576) throw new Error(`${label} is unexpectedly large`);
}

export async function ensurePrivateDirectory(path) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`${path} must be a real directory, not a symbolic link`);
    }
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      await mkdir(path, { recursive: false, mode: 0o700 });
      return;
    }
    throw error;
  }
}

export function parseKeystoreAddress(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Keystore is not valid JSON");
  }
  const crypto = parsed.crypto ?? parsed.Crypto;
  if (parsed.version !== 3 || !crypto || crypto.cipher !== "aes-128-ctr" || crypto.kdf !== "scrypt") {
    throw new Error("Keystore must be a standard version-3 scrypt/aes-128-ctr file");
  }
  const params = crypto.kdfparams;
  if (
    !params ||
    !Number.isSafeInteger(params.n) || params.n < 131_072 || params.n > 1_048_576 ||
    params.r !== 8 || params.p !== 1
  ) {
    throw new Error("Keystore has unexpected or unsafe scrypt parameters");
  }
  if (typeof parsed.address !== "string" || !/^(?:0x)?[0-9a-fA-F]{40}$/.test(parsed.address)) {
    throw new Error("Keystore does not contain a valid wallet address");
  }
  return getAddress(parsed.address.startsWith("0x") ? parsed.address : `0x${parsed.address}`);
}

export async function readKeystoreAddress(path = KEYSTORE_PATH) {
  await assertRegularFile(path, "Keystore");
  return parseKeystoreAddress(await readFile(path, "utf8"));
}

export async function readEncryptedKeystore(path = KEYSTORE_PATH) {
  await readKeystoreAddress(path);
  return readFile(path, "utf8");
}

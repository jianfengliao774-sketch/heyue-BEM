import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { KEYSTORE_PATH } from "./constants.mjs";
import { ensurePrivateDirectory } from "./keystore.mjs";

if (process.env.TAPEOUT_KEYSTORE_WRAPPER_GUARD !== "1") {
  throw new Error("Run create-keystore.ps1 so hidden input, runtime checks and ACL hardening are enforced");
}

function redactError(error) {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/0x[0-9a-fA-F]{64,}/g, "[redacted hex]").slice(0, 500);
}
process.on("uncaughtException", (error) => {
  process.stderr.write(`ERROR: ${redactError(error)}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  process.stderr.write(`ERROR: ${redactError(error)}\n`);
  process.exit(1);
});

let input = "";
for await (const chunk of process.stdin) {
  input += chunk.toString();
  if (input.length > 8_192) throw new Error("Secret input is unexpectedly large");
}

let privateKey;
let password;
let passwordAgain;
try {
  [privateKey, password, passwordAgain] = input.replace(/\r/g, "").split("\n");
  if (!privateKey || !password || !passwordAgain) {
    throw new Error("Private key and both password entries are required through standard input");
  }
  if (password !== passwordAgain) throw new Error("The two keystore passwords do not match");
  if (password.length < 24) throw new Error("Keystore password must contain at least 24 characters");
  if (!/^[\x20-\x7e]+$/.test(password)) {
    throw new Error("Keystore password must use printable ASCII characters only");
  }

  let wallet;
  try {
    const trimmed = privateKey.trim();
    const normalized = /^[0-9a-fA-F]{64}$/.test(trimmed) ? `0x${trimmed}` : trimmed;
    wallet = new Wallet(normalized);
  } catch {
    throw new Error("The locally entered private key is invalid");
  }

  await ensurePrivateDirectory(new URL("../secrets/", import.meta.url));
  const encrypted = await wallet.encrypt(password);
  await writeFile(KEYSTORE_PATH, encrypted, { encoding: "utf8", mode: 0o600, flag: "wx" });
  const roundTrip = await Wallet.fromEncryptedJson(encrypted, password);
  if (roundTrip.address !== wallet.address) throw new Error("Keystore round-trip address check failed");
  process.stdout.write(`Encrypted keystore created for ${wallet.address}\n`);
  process.stdout.write(`Path: ${fileURLToPath(KEYSTORE_PATH)}\n`);
} finally {
  input = "";
  privateKey = "";
  password = "";
  passwordAgain = "";
}

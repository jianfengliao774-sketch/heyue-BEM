import test from "node:test";
import assert from "node:assert/strict";
import { Wallet, id } from "ethers";
import { parseKeystoreAddress } from "../src/keystore.mjs";

const DUMMY_TEST_KEY = id("tapeout-tool deterministic test key; never use on-chain");
const DUMMY_TEST_PASSWORD = "test-only-password-0123456789";

test("standard encrypted keystore passes strict metadata validation", async () => {
  const wallet = new Wallet(DUMMY_TEST_KEY);
  const encrypted = await wallet.encrypt(DUMMY_TEST_PASSWORD);
  assert.equal(parseKeystoreAddress(encrypted), wallet.address);
  assert.equal((await Wallet.fromEncryptedJson(encrypted, DUMMY_TEST_PASSWORD)).address, wallet.address);
});

test("weak or unexpected keystore metadata fails closed", async () => {
  const wallet = new Wallet(DUMMY_TEST_KEY);
  const parsed = JSON.parse(await wallet.encrypt(DUMMY_TEST_PASSWORD));
  const crypto = parsed.crypto ?? parsed.Crypto;
  crypto.kdfparams.n = 2;
  assert.throws(() => parseKeystoreAddress(JSON.stringify(parsed)), /unsafe scrypt parameters/);
  crypto.kdfparams.n = 131_072;
  crypto.cipher = "not-the-pinned-cipher";
  assert.throws(() => parseKeystoreAddress(JSON.stringify(parsed)), /standard version-3/);
});

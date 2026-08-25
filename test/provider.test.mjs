import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  assertRecentBlockQuorum,
  createProvider,
  groupRpcUrlsByTrust,
  redactRpcUrls,
  sanitizeRpcUrl
} from "../src/provider.mjs";

const HASH_A = `0x${"11".repeat(32)}`;
const HASH_B = `0x${"22".repeat(32)}`;

function fakeProvider(head, hash = HASH_A, chainId = 56n) {
  return {
    async getNetwork() {
      return { chainId };
    },
    async getBlockNumber() {
      return head;
    },
    async getBlock(number) {
      return { number, hash };
    }
  };
}

test("RPC display URLs remove credentials, paths, queries and fragments", () => {
  const secretUrl = "https://alice:password@rpc.example.com:8545/private/key?token=abc#fragment";
  assert.equal(sanitizeRpcUrl(secretUrl), "https://rpc.example.com:8545");
  const redacted = redactRpcUrls(`failed ${secretUrl}`);
  assert.equal(redacted, "failed https://rpc.example.com:8545");
  assert.doesNotMatch(redacted, /alice|password|private|token|fragment|abc/u);
});

test("RPC URLs require TLS except on loopback", () => {
  assert.equal(sanitizeRpcUrl("http://rpc.example.com/key"), "[invalid RPC URL]");
  assert.equal(sanitizeRpcUrl("http://127.0.0.1:8545/key"), "http://127.0.0.1:8545");
  assert.equal(sanitizeRpcUrl("http://[::1]:8545/key"), "http://[::1]:8545");
});

test("trust grouping never exposes raw custom RPC credentials", () => {
  const groups = groupRpcUrlsByTrust({
    urls: [
      "https://alice:password@rpc-a.example/private?token=abc",
      "https://rpc-a.example/another-secret",
      "https://bob:other@rpc-b.example/key/two"
    ],
    includeDefaults: false
  });
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((group) => group.trustGroup), ["rpc-a.example", "rpc-b.example"]);
  const serialized = JSON.stringify(groups);
  assert.doesNotMatch(serialized, /alice|password|private|token|abc|another-secret|bob|other|key\/two/u);
  assert.match(serialized, /https:\/\/rpc-a\.example/u);
});

test("provider keeps path/query/userinfo semantics only in the actual request", async () => {
  const received = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push({
      url: request.url,
      authorization: request.headers.authorization,
      method: JSON.parse(body).method
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0x38" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.equal(typeof address, "object");
  const secretUrl =
    `http://alice:password@127.0.0.1:${address.port}/private/key?token=abc#fragment`;
  let provider;
  try {
    const created = await createProvider({
      urls: [secretUrl],
      includeDefaults: false,
      timeoutMs: 2_000
    });
    provider = created.provider;
    assert.equal(created.rpcUrl, `http://127.0.0.1:${address.port}`);
    assert.equal(await provider.send("eth_chainId", []), "0x38");
  } finally {
    if (provider) await provider.destroy();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
  assert.ok(received.length >= 2);
  for (const request of received) {
    assert.equal(request.url, "/private/key?token=abc");
    assert.equal(request.authorization, `Basic ${Buffer.from("alice:password").toString("base64")}`);
  }
});

test("bundled RPCs form bnbchain.org and publicnode.com trust groups", () => {
  const groups = groupRpcUrlsByTrust({ urls: [] });
  assert.deepEqual(
    groups.map((group) => group.trustGroup).sort(),
    ["bnbchain.org", "publicnode.com"]
  );
});

test("custom subdomains of bundled operators do not count as independent trust groups", () => {
  const groups = groupRpcUrlsByTrust({
    urls: ["https://private.bnbchain.org/key", "https://tenant.publicnode.com/key"],
    includeDefaults: true
  });
  assert.deepEqual(
    groups.map((group) => group.trustGroup).sort(),
    ["bnbchain.org", "publicnode.com"]
  );
});

test("recent block quorum accepts close heads with an identical common hash", async () => {
  const result = await assertRecentBlockQuorum([
    { provider: fakeProvider(100), trustGroup: "operator-a" },
    { provider: fakeProvider(103), trustGroup: "operator-b" }
  ]);
  assert.equal(result.headDifference, 3);
  assert.equal(result.commonBlockNumber, 98);
  assert.equal(result.commonBlockHash, HASH_A);
});

test("recent block quorum fails closed on hash mismatch, head skew or duplicate trust", async () => {
  await assert.rejects(
    assertRecentBlockQuorum([
      { provider: fakeProvider(100, HASH_A), trustGroup: "operator-a" },
      { provider: fakeProvider(100, HASH_B), trustGroup: "operator-b" }
    ]),
    /hash mismatch/u
  );
  await assert.rejects(
    assertRecentBlockQuorum([
      { provider: fakeProvider(100), trustGroup: "operator-a" },
      { provider: fakeProvider(106), trustGroup: "operator-b" }
    ]),
    /height difference/u
  );
  await assert.rejects(
    assertRecentBlockQuorum([
      { provider: fakeProvider(100), trustGroup: "same" },
      { provider: fakeProvider(100), trustGroup: "same" }
    ]),
    /distinct trust groups/u
  );
});

import { FetchRequest, JsonRpcProvider } from "ethers";
import { CHAIN_ID, DEFAULT_RPC_URLS } from "./constants.mjs";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_HEAD_DIFFERENCE = 5;
const DEFAULT_CONFIRMATION_DEPTH = 2;

function parseRpcUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value).trim());
  } catch {
    throw new Error("RPC endpoint must be a valid absolute URL");
  }
  const localHttpHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && localHttpHosts.has(parsed.hostname.toLowerCase()))
  ) {
    throw new Error("RPC endpoint must use https (http is allowed only for loopback hosts)");
  }
  if (!parsed.hostname) throw new Error("RPC endpoint is missing a hostname");
  return parsed;
}

// This is the only RPC URL representation that may be returned to callers or
// included in diagnostics. Credentials, path API keys, query strings and
// fragments deliberately remain available only to the actual HTTP provider.
export function sanitizeRpcUrl(value) {
  try {
    const parsed = parseRpcUrl(value);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "[invalid RPC URL]";
  }
}

export function redactRpcUrls(value) {
  return String(value).replace(/https?:\/\/[^\s"'<>]+/giu, (match) => sanitizeRpcUrl(match));
}

function safeRpcError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return redactRpcUrls(message);
}

function normalizedActualUrl(value) {
  const raw = String(value).trim();
  parseRpcUrl(raw);
  return raw;
}

function defaultTrustGroup(url) {
  const hostname = parseRpcUrl(url).hostname.toLowerCase();
  if (hostname === "bnbchain.org" || hostname.endsWith(".bnbchain.org")) return "bnbchain.org";
  if (hostname === "publicnode.com" || hostname.endsWith(".publicnode.com")) return "publicnode.com";
  return hostname;
}

function candidateRecords(options = {}) {
  const custom = options.urls === undefined
    ? (process.env.BSC_RPC_URL?.trim() ? [process.env.BSC_RPC_URL.trim()] : [])
    : options.urls;
  if (!Array.isArray(custom)) throw new Error("RPC urls option must be an array");

  const records = [];
  const seen = new Set();
  const add = (value) => {
    const url = normalizedActualUrl(value);
    if (seen.has(url)) return;
    seen.add(url);
    const parsed = parseRpcUrl(url);
    records.push({
      url,
      trustGroup: defaultTrustGroup(url)
    });
  };

  for (const url of custom) add(url);
  if (options.includeDefaults !== false) {
    for (const url of DEFAULT_RPC_URLS) add(url);
  }
  if (records.length === 0) throw new Error("No RPC endpoints were configured");
  return records;
}

export function groupRpcUrlsByTrust(options = {}) {
  const groups = new Map();
  for (const record of candidateRecords(options)) {
    const current = groups.get(record.trustGroup) ?? [];
    current.push(record.url);
    groups.set(record.trustGroup, current);
  }
  return [...groups].map(([trustGroup, urls]) => ({
    trustGroup,
    // Expose only display-safe endpoint identities. Raw URLs remain confined
    // to candidateRecords() and the actual HTTP provider.
    rpcUrls: urls.map(sanitizeRpcUrl)
  }));
}

async function probe(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const request = transportRequest(url, timeoutMs);
  request.method = "POST";
  request.body = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
  const response = await request.send();
  if (!response.ok()) throw new Error(`HTTP ${response.statusCode}`);
  const payload = response.bodyJson;
  if (payload.error) throw new Error(payload.error.message || "RPC error");
  if (typeof payload.result !== "string") throw new Error("RPC returned no chain id");
  if (BigInt(payload.result) !== CHAIN_ID) {
    throw new Error(`wrong chain id ${payload.result}`);
  }
}

function transportRequest(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const parsed = parseRpcUrl(url);
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  parsed.username = "";
  parsed.password = "";
  // Fragments are never part of an HTTP request and may contain a display-only
  // label; path and query API credentials remain unchanged for the transport.
  parsed.hash = "";

  const request = new FetchRequest(parsed.toString());
  if (username || password) request.setCredentials(username, password);
  if (parsed.protocol === "http:") request.allowInsecureAuthentication = true;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("RPC timeout must be a positive safe integer");
  }
  request.timeout = timeoutMs;
  return request;
}

function providerFor(url) {
  const provider = new JsonRpcProvider(transportRequest(url), Number(CHAIN_ID), {
    staticNetwork: true,
    batchMaxCount: 1
  });
  provider.pollingInterval = 1_000;
  return provider;
}

export async function createProvider(options = {}) {
  const failures = [];
  for (const { url } of candidateRecords(options)) {
    try {
      await probe(url, options.timeoutMs);
      return { provider: providerFor(url), rpcUrl: sanitizeRpcUrl(url) };
    } catch (error) {
      failures.push(`${sanitizeRpcUrl(url)}: ${safeRpcError(error)}`);
    }
  }
  throw new Error(`No BSC RPC endpoint passed chain verification:\n${failures.join("\n")}`);
}

// Returns one independently probed provider per hostname-based trust group.
// The bundled endpoints intentionally collapse into two operator groups:
// bnbchain.org and publicnode.com. Custom endpoints are grouped by hostname.
export async function createQuorumProviders(options = {}) {
  const minimum = options.minTrustGroups ?? 2;
  if (!Number.isSafeInteger(minimum) || minimum < 2) {
    throw new Error("RPC quorum requires at least two trust groups");
  }

  const grouped = new Map();
  for (const record of candidateRecords(options)) {
    const entries = grouped.get(record.trustGroup) ?? [];
    entries.push(record.url);
    grouped.set(record.trustGroup, entries);
  }

  const results = await Promise.all(
    [...grouped].map(async ([trustGroup, urls]) => {
      const failures = [];
      for (const url of urls) {
        try {
          await probe(url, options.timeoutMs);
          return {
            entry: {
              provider: providerFor(url),
              rpcUrl: sanitizeRpcUrl(url),
              trustGroup
            },
            failures
          };
        } catch (error) {
          failures.push(`${sanitizeRpcUrl(url)}: ${safeRpcError(error)}`);
        }
      }
      return { entry: null, failures };
    })
  );

  const providers = results.flatMap((result) => (result.entry ? [result.entry] : []));
  if (providers.length < minimum) {
    const failures = results.flatMap((result) => result.failures);
    throw new Error(
      `RPC quorum unavailable: ${providers.length}/${minimum} independent trust groups passed` +
        (failures.length ? `\n${failures.join("\n")}` : "")
    );
  }
  return { providers, trustGroupCount: providers.length };
}

function quorumEntries(input) {
  const values = Array.isArray(input) ? input : input?.providers;
  if (!Array.isArray(values) || values.length < 2) {
    throw new Error("At least two RPC providers are required for quorum verification");
  }
  return values.map((value, index) => {
    const provider = value?.provider ?? value;
    if (!provider || typeof provider.getNetwork !== "function") {
      throw new Error(`RPC quorum entry ${index + 1} is not a provider`);
    }
    return {
      provider,
      trustGroup: String(value?.trustGroup ?? `provider-${index + 1}`),
      rpcUrl: value?.rpcUrl ? sanitizeRpcUrl(value.rpcUrl) : null
    };
  });
}

export async function assertRecentBlockQuorum(input, options = {}) {
  const entries = quorumEntries(input);
  const groups = new Set(entries.map((entry) => entry.trustGroup));
  if (groups.size !== entries.length) {
    throw new Error("RPC quorum entries must belong to distinct trust groups");
  }

  const maxHeadDifference = options.maxHeadDifference ?? DEFAULT_MAX_HEAD_DIFFERENCE;
  const confirmationDepth = options.confirmationDepth ?? DEFAULT_CONFIRMATION_DEPTH;
  if (!Number.isSafeInteger(maxHeadDifference) || maxHeadDifference < 0) {
    throw new Error("maxHeadDifference must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(confirmationDepth) || confirmationDepth < 0) {
    throw new Error("confirmationDepth must be a non-negative safe integer");
  }

  const status = await Promise.all(
    entries.map(async (entry) => {
      const [network, head] = await Promise.all([
        entry.provider.getNetwork(),
        entry.provider.getBlockNumber()
      ]);
      if (network.chainId !== CHAIN_ID) {
        throw new Error(
          `RPC trust group ${entry.trustGroup} is on chain ${network.chainId}; expected ${CHAIN_ID}`
        );
      }
      if (!Number.isSafeInteger(head) || head < 0) {
        throw new Error(`RPC trust group ${entry.trustGroup} returned an invalid head height`);
      }
      return { ...entry, head };
    })
  );

  const heads = status.map((entry) => entry.head);
  const minimumHead = Math.min(...heads);
  const maximumHead = Math.max(...heads);
  const headDifference = maximumHead - minimumHead;
  if (headDifference > maxHeadDifference) {
    throw new Error(
      `RPC head height difference ${headDifference} exceeds allowed maximum ${maxHeadDifference}`
    );
  }
  if (minimumHead < confirmationDepth) {
    throw new Error("RPC heads are too low for the requested confirmation depth");
  }

  const commonBlockNumber = minimumHead - confirmationDepth;
  const headers = await Promise.all(
    status.map(async (entry) => {
      const block = await entry.provider.getBlock(commonBlockNumber);
      if (
        !block ||
        block.number !== commonBlockNumber ||
        typeof block.hash !== "string" ||
        !/^0x[0-9a-fA-F]{64}$/.test(block.hash)
      ) {
        throw new Error(
          `RPC trust group ${entry.trustGroup} did not return a valid common block header`
        );
      }
      return { trustGroup: entry.trustGroup, hash: block.hash.toLowerCase() };
    })
  );

  const expectedHash = headers[0].hash;
  const mismatch = headers.find((header) => header.hash !== expectedHash);
  if (mismatch) {
    throw new Error(`RPC common block hash mismatch at height ${commonBlockNumber}`);
  }

  return {
    chainId: CHAIN_ID,
    heads: status.map(({ trustGroup, head }) => ({ trustGroup, head })),
    headDifference,
    commonBlockNumber,
    commonBlockHash: expectedHash
  };
}

export const verifyProviderQuorum = assertRecentBlockQuorum;

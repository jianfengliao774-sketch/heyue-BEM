import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (!process.env.LOCALAPPDATA) {
  throw new Error("LOCALAPPDATA is required for the persistent private state directory");
}

export const CHAIN_ID = 56n;
export const CHAIN_NAME = "BNB Smart Chain";

export const DEFAULT_RPC_URLS = Object.freeze([
  "https://bsc-dataseed.bnbchain.org",
  "https://bsc-dataseed-public.bnbchain.org",
  "https://bsc-rpc.publicnode.com"
]);

export const FACTORY = "0x68224F668083c29e9800Be2a646d42d18cedF7e2";
export const MINING = "0x7E2E0DC66a3bD9103E69b766afA62d9f7b697b46";

// Copied from the user's circuit export. It decodes to 1 NAND + 9 LATCH.
export const NETLIST =
  "0x0100000a00000002000002010000030100000401000005010000060100000701000008010000090100000a";
export const N_IN = 0;
export const N_OUT = 8;
export const REQUIRED_NAND = 1n;
export const REQUIRED_LATCH = 9n;

// This release is deliberately scoped to the user's first requested copy.
// Copies 2-4 require a separately reviewed release with a new operation id.
export const REQUESTED_COPY_COUNT = 4;
export const ACTIVE_COPY_NUMBER = 1;
export const OPERATION_ID = "tapeout-johnson-8bit-copy-1-of-4";

export const TARGETS = Object.freeze([
  Object.freeze({
    key: "tapeout",
    label: "TapeOut",
    circuits: "0xb1024b89886B9a34Aa4ff5F31C411D708b20a14C",
    transistors: "0xCC42ba5De07f01B472a5b14cF45aBcCA79Eb8087",
    expectedOnchainName: "TapeOut",
    expectedMultiplier: 1n
  }),
  Object.freeze({
    key: "behemoth",
    label: "Behemoth (on-chain name: Blonskr_No1)",
    circuits: "0x1F5Cb4aeaE1807Bf60c3b9C0D8aDBCC14e91f12C",
    transistors: "0xE2DfD802081C7a05341E20b6582b04b908e8550c",
    expectedOnchainName: "Blonskr_No1",
    expectedMultiplier: 6n
  })
]);

export const ACTIVE_TARGETS = Object.freeze([
  TARGETS.find((target) => target.key === "tapeout")
]);

// Fail-closed pins observed on BSC block 117,996,470 (2026-08-25).
// The factory is currently NOT sealed, so these values can change after an
// upgrade. A changed pin must be audited before this tool is updated.
export const PINS = Object.freeze({
  factoryProxyCodeHash: "0xed6b710a769987f50494d713f278817992e3266e45898a990be878efc2fcbbce",
  factoryOwner: "0x571d447f4f24688eC35Ccf07f1D6993655F6aF15",
  factoryImplementation: "0xa68ccf4931d98ad0a4be15ee40542edc0dec6422",
  factoryImplementationCodeHash: "0x2195fb3756356850d8c3cb01568d0180aa7aafa077ea474026af2de5038ef7f4",
  circuitsProxyCodeHash: "0xd8c4b0216e0aadd615fbd134465b6af060a11769edc7c844d8f14d1b8a783992",
  circuitBeacon: "0xf8D6d8EB894d6971c8976Ad8b4971cbEFE028156",
  circuitImplementation: "0xb9e2F952b67c54f28A8fAe544CE5A15BA31761de",
  circuitImplementationCodeHash: "0x4566f8ab0192a69c9f4610c9ac18b3c76968792b003c19b9e859e2a75477241e",
  transistorsProxyCodeHash: "0xeadb02c1bca8b1501036e5f32064ed69c6b4feb57dea05c4a56aad62ee492393",
  transistorBeacon: "0xa528e147d7e065249fc52864502c9b245C6c9f66",
  transistorImplementation: "0x32e1fa125B6Abe0FF12eeC43E2daB482019a1E97",
  transistorImplementationCodeHash: "0xe52e7acdef8c120b2e304ef3174faf6407e6b5c6d097db3d51bb1fc6493fbc27",
  miningProxyCodeHash: "0xed6b710a769987f50494d713f278817992e3266e45898a990be878efc2fcbbce",
  miningOwner: "0xbc951f39eA94818f54A6AbBF0FAC1Fe6AEce4876",
  miningImplementation: "0x7637b9a68aC4E78D0c79bf730f1De0caeF0f8CAE",
  miningImplementationCodeHash: "0xc741b53e76a473c97a93cc0d8010f1d095b19501fca80978db3aedebafab42b7"
});

export const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export const MAX_FEE_PER_GAS = 5_000_000_000n; // 5 gwei hard stop.
export const MAX_GAS_PER_TRANSACTION = 500_000n;
export const MAX_PADDED_TOTAL_GAS_COST = 10_000_000_000_000_000n; // 0.01 BNB.
export const RECEIPT_CONFIRMATIONS = 3;

export const DATA_DIRECTORY_PATH = join(process.env.LOCALAPPDATA, "heyue-BEM", "bsc-56");
export const DATA_DIRECTORY_URL = pathToFileURL(DATA_DIRECTORY_PATH);
export const KEYSTORE_PATH = pathToFileURL(join(DATA_DIRECTORY_PATH, "tapeout-wallet.json"));
export const JOURNAL_PATH = pathToFileURL(join(DATA_DIRECTORY_PATH, "tapeout-journal.jsonl"));

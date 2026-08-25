import { assertRecentBlockQuorum, createQuorumProviders } from "./provider.mjs";
import { assertPreflightConsensus, printPreflight, runPreflight } from "./preflight.mjs";
import { installSafeErrorHandlers } from "./errors.mjs";

installSafeErrorHandlers();

const quorum = await createQuorumProviders({ minTrustGroups: 2 });
const quorumEntries = quorum.providers;
try {
  const anchor = await assertRecentBlockQuorum(quorumEntries);
  process.stdout.write(
    `Verified RPC quorum: ${quorumEntries.map((entry) => `${entry.trustGroup} ${entry.rpcUrl}`).join(" + ")}; ` +
      `common block ${anchor.commonBlockNumber}\n`
  );
  const reports = await Promise.all(quorumEntries.map((entry) => runPreflight(entry.provider)));
  assertPreflightConsensus(reports, { requireReady: false });
  await assertRecentBlockQuorum(quorumEntries);
  printPreflight(reports[0]);
} finally {
  await Promise.all(quorumEntries.map((entry) => entry.provider.destroy()));
}

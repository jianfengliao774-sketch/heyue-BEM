import { assertRecentBlockQuorum, createQuorumProviders } from "./provider.mjs";
import { assertPreflightConsensus, printPreflight, runPreflight } from "./preflight.mjs";
import { installSafeErrorHandlers } from "./errors.mjs";
import { ACTIVE_TARGETS } from "./constants.mjs";
import { PLAN_DIGEST, assertExecutionPlan } from "./execution-plan.mjs";

installSafeErrorHandlers();
assertExecutionPlan();

const quorum = await createQuorumProviders({ minTrustGroups: 2 });
const quorumEntries = quorum.providers;
try {
  const anchor = await assertRecentBlockQuorum(quorumEntries);
  process.stdout.write(
    `Verified RPC quorum: ${quorumEntries.map((entry) => `${entry.trustGroup} ${entry.rpcUrl}`).join(" + ")}; ` +
      `common block ${anchor.commonBlockNumber}\n`
  );
  process.stdout.write(`Inspection is locked to TapeOut copy 1 plan ${PLAN_DIGEST}\n`);
  const reports = await Promise.all(
    quorumEntries.map((entry) => runPreflight(entry.provider, null, { targets: ACTIVE_TARGETS }))
  );
  assertPreflightConsensus(reports, { requireReady: false });
  await assertRecentBlockQuorum(quorumEntries);
  printPreflight(reports[0]);
} finally {
  await Promise.all(quorumEntries.map((entry) => entry.provider.destroy()));
}

import { CONFIRMATION_PHRASE, assertExecutionPlan } from "./execution-plan.mjs";

assertExecutionPlan();
process.stdout.write(CONFIRMATION_PHRASE);

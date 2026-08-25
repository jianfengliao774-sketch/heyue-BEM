import { redactRpcUrls } from "./provider.mjs";

export function safeErrorMessage(error) {
  const raw = error && typeof error === "object"
    ? error.shortMessage || error.reason || error.message || "unknown error"
    : String(error);
  return redactRpcUrls(String(raw))
    .replace(/0x[0-9a-fA-F]{128,}/g, "[redacted long hex]")
    .slice(0, 800);
}

export function installSafeErrorHandlers() {
  process.on("uncaughtException", (error) => {
    process.stderr.write(`ERROR: ${safeErrorMessage(error)}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", (error) => {
    process.stderr.write(`ERROR: ${safeErrorMessage(error)}\n`);
    process.exit(1);
  });
}

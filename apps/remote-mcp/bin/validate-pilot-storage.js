import { createPilotStore, loadPilotConfig } from "../src/pilot-store.js";

const configPath = process.env.PILOT_CONFIG_PATH;
const usageLogPath = process.env.PILOT_USAGE_LOG_PATH;

function safeCode(error) {
  if (error && typeof error === "object" && typeof error.code === "string") return error.code;
  if (error?.name === "PilotConfigError") return "PILOT_CONFIG_INVALID";
  return "PILOT_STORAGE_UNAVAILABLE";
}

if (!configPath || !usageLogPath) {
  console.error(JSON.stringify({ event: "pilot_storage_invalid_environment" }));
  process.exitCode = 1;
} else {
  try {
    const config = await loadPilotConfig(configPath);
    createPilotStore(config, { usageLogPath });
    console.log(JSON.stringify({ event: "pilot_storage_ready" }));
  } catch (error) {
    // Config path, exception message, log line and document content can be
    // sensitive. Only a stable category reaches process-manager logs.
    console.error(JSON.stringify({ event: "pilot_storage_unavailable", code: safeCode(error) }));
    process.exitCode = 1;
  }
}

import { startServer } from "./app.js";
import { loadConfig } from "./config.js";
import { log } from "./log.js";

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  // Configuration errors are written by us and never include secret values.
  console.error((error as Error).message);
  process.exit(1);
}

const server = await startServer(config);
log(`listening_on_${server.port}`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log("shutting_down");
    void server.close().then(() => process.exit(0));
  });
}

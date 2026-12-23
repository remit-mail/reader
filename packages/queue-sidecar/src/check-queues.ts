import { loadQueuesConfig } from "./queues-config.js";

// `remit update` runs this on a release's queues.json. A file the sidecar would
// not start on throws, and the exit code is the answer.
loadQueuesConfig(process.argv[2] ?? "");

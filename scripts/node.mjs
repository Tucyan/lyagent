import { spawnSync } from "node:child_process";
import { dirname, delimiter } from "node:path";

// npm prepends ancestor node_modules/.bin folders. A different node there breaks native modules.
const node = process.env.npm_node_execpath || process.execPath;
process.env.PATH = dirname(node) + delimiter + process.env.PATH;
const result = spawnSync(node, process.argv.slice(2), { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

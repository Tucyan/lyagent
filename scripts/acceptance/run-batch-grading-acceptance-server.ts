import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createBatchGradingServer } from "../../e2e/batch-grading-server.js";

const workspaceRoot = path.resolve(process.env.COURSE_AGENT_WORKSPACE ?? "workspace-m5-acceptance");
await mkdir(workspaceRoot, { recursive: true });
const app = await createBatchGradingServer(workspaceRoot, 5_000);
const port = Number(process.env.PORT ?? 3001);
const origin = await app.listen({ host: "127.0.0.1", port });
console.log(`M5 deterministic acceptance server ready at ${origin}/grading/batches (${workspaceRoot})`);

import { appVersion } from "./core/versions.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { createServer } from "./api/server.js";
import { registerWebAssets } from "./api/web-assets.js";
import { defaultSecretRoot, FileCredentialStore, WindowsDpapiProtector } from "./config/credential-store.js";
import { createConfiguredModels } from "./models/openai-compatible.js";
import { createPrimaryModelRuntime } from "./models/runtime.js";
import { createWebEvidenceFactory } from "./services/web-evidence-factory.js";
import { OpenAICompatibleStudentIdentityClient } from "./services/student-identity-service.js";
import { LocalDocumentConversionClient } from "./services/local-conversion-client.js";
import { ModelConfigService } from "./services/model-config-service.js";
import { resolveWorkspaceIdentity } from "./config/workspace-identity.js";
import { resolveApiPort } from "./config/api-port.js";

const workspaceIdentity = await resolveWorkspaceIdentity(path.resolve(process.env.COURSE_AGENT_WORKSPACE ?? "workspace"));
const workspaceRoot = workspaceIdentity.canonicalRoot;
const port = resolveApiPort(process.env);
const logger = pino({ name: "course-agent", level: process.env.LOG_LEVEL ?? "info" });
const credentialStore = new FileCredentialStore(defaultSecretRoot(workspaceIdentity.hash), new WindowsDpapiProtector());
const modelConfigService = new ModelConfigService({ workspaceRoot, credentials: credentialStore });
const { config, apiKeys } = await modelConfigService.loadRuntimeConfig();
const conversionClient = new LocalDocumentConversionClient();
const converterHealth = await conversionClient.health();
const primaryApiKey = apiKeys[config.models.primary.providerId];
const visionApiKey = config.models.vision ? apiKeys[config.models.vision.providerId] : undefined;
const configuredModels = createConfiguredModels({ config: config.models, getApiKey: async (providerId) => apiKeys[providerId] });
const webFactory = await createWebEvidenceFactory(config.webSearch);
const runtime = createPrimaryModelRuntime({ workspaceRoot, configured: configuredModels, ...(primaryApiKey ? { apiKey: primaryApiKey } : {}), ...(visionApiKey ? { visionApiKey } : {}), ...(webFactory ? { webFactory } : {}) });
const app = await createServer({
  workspaceRoot,
  ...(runtime.materialPlanner ? { materialPlanner: runtime.materialPlanner } : {}),
  ...(runtime.courseQaAgentFactory ? { courseQaAgentFactory: runtime.courseQaAgentFactory } : {}),
  ...(runtime.qaSessionTitleGenerator ? { qaSessionTitleGenerator: runtime.qaSessionTitleGenerator } : {}),
  ...(runtime.rubricDesignerFactory ? { rubricDesignerFactory: runtime.rubricDesignerFactory } : {}),
  ...(webFactory ? { webEvidenceFactory: webFactory } : {}),
  ...(primaryApiKey ? { studentIdentityClient: new OpenAICompatibleStudentIdentityClient({ apiKey: primaryApiKey, providerId: config.models.primary.providerId, baseUrl: config.models.primary.baseUrl, model: config.models.primary.modelId }) } : {}),
  conversionClient,
  submissionConversionOptions: { pollIntervalMs: config.converter.pollIntervalMs, taskTimeoutSeconds: config.converter.taskTimeoutSeconds, maxAttempts: config.converter.maxAttempts },
  ...(runtime.gradingAgentFactory ? { gradingAgentFactory: runtime.gradingAgentFactory } : {}),
  ...(runtime.gradingAgentFactory ? { submissionTitleAgentFactory: runtime.gradingAgentFactory } : {}),
  modelStatus: runtime.status,
  modelConfigService,
  runtimeStatus: { appVersion, appPort: port, converter: { provider: "local", status: "ready", version: converterHealth.version ?? "local-mupdf-fflate", device: "in-process", port: 0 }, workspaceConfigured: Boolean(primaryApiKey) },
  ...(process.env.COURSE_AGENT_SUPERVISED === "1" ? { requestRestart: () => { void app.close().finally(() => process.exit(42)); } } : {}),
  ...(process.env.COURSE_AGENT_RUNTIME_OWNER ? { runtimeOwnerToken: process.env.COURSE_AGENT_RUNTIME_OWNER } : {}),
  modelApiSecurity: {
    csrfToken: process.env.COURSE_AGENT_CSRF_TOKEN ?? randomUUID(),
    allowedOrigin: process.env.COURSE_AGENT_ORIGIN ?? `http://127.0.0.1:${port}`,
    isLoopback: (request) => request.ip === "127.0.0.1" || request.ip === "::1",
  },
});
await registerWebAssets(app, path.resolve("dist/web"));
await app.listen({ host: "127.0.0.1", port });
logger.info({ workspace: workspaceRoot, port, model: runtime.status }, "course-agent server is ready");

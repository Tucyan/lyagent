import { createDdgsRunner, probeDdgs, type DdgsProcessExecutor } from "./ddgs-process-runner.js";
import { DdgsSearchService } from "./ddgs-search-service.js";
import { SafeWebFetcher } from "./safe-web-fetcher.js";
import { WebEvidenceService } from "./web-evidence-service.js";

export async function createWebEvidenceFactory(
  config: { enabled: boolean; maxResults: number; pythonCommand?: string },
  execute?: DdgsProcessExecutor,
) {
  if (!config.enabled || !(await probeDdgs(config.pythonCommand, execute))) return undefined;
  const search = new DdgsSearchService(createDdgsRunner(execute, config.pythonCommand), { maxResults: config.maxResults });
  const fetcher = new SafeWebFetcher();
  return () => new WebEvidenceService(search, (url) => fetcher.fetch(url));
}

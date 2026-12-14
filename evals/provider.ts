import {
  createModels,
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";

export const profile = {
  model: "deepseek-v4-flash",
  provider: "deepseek",
  executionLimits: { maxTurns: 12, maxToolCalls: 24, timeoutMs: 120000 },
};
export function tool(name: string, args: Record<string, unknown>) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

export function provider(real: boolean) {
  const key = real ? process.env.DEEPSEEK_API_KEY : undefined;
  if (real && (process.env.RUN_REAL_AI !== "1" || !key)) throw Error("explicit opt-in required");
  const models = createModels();
  const faux = real
    ? undefined
    : fauxProvider({ tokensPerSecond: 1000000, provider: "offline", models: [{ id: "course-replay" }] });
  models.setProvider(faux?.provider ?? deepseekProvider());
  const model = faux?.getModel() ?? models.getModel(profile.provider, profile.model);
  if (!model) throw Error("model unavailable");
  const stream = models.streamSimple.bind(models);
  const meter = () => ({ calls: 0, measured: 0, tokens: 0, usd: 0 });
  let current = meter();
  models.streamSimple = (...args) => {
    // Late responses from aborted requests must not be charged to the next case.
    const usageRow = current;
    usageRow.calls++;
    const message = stream(...args);
    if (real)
      void message
        .result()
        .then(({ usage, stopReason }) => {
          usageRow.tokens += usage.totalTokens;
          if (stopReason === "error" || stopReason === "aborted" || !usage.totalTokens || !(usage.cost.total > 0))
            return;
          usageRow.measured++;
          usageRow.usd += usage.cost.total;
        })
        .catch(() => {
          /* Missing usage is reported as unknown. */
        });
    return message;
  };
  return {
    agent: { model, models, executionLimits: profile.executionLimits, getApiKey: () => key ?? "offline" },
    prepare(steps: AssistantMessage[]) {
      current = meter();
      faux?.setResponses(steps);
    },
    usage: () => ({
      calls: real ? current.calls : 0,
      replayed: real ? 0 : current.calls,
      tokens: current.tokens,
      usd: real && current.measured !== current.calls ? null : current.usd,
    }),
  };
}

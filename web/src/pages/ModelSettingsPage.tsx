import { useEffect, useState, type FormEvent } from "react";
import { useToast } from "../components/ToastProvider";
import { apiFetch } from "../lib/api";
import { useConverterStatus } from "../lib/use-converter-status";
import {
  buildModelSettingsPayload,
  modelConfigurationFailureMessage,
  modelConfigurationFailureReason,
  modelSettingsRequest,
  modelSettingsStateFromStatus,
  waitForRestartHealth,
  rememberModelSettingsSave,
  consumeModelSettingsSave,
  type ModelSettingsFormState,
  type ModelSettingsStatus,
} from "./model-settings-page-model";

export function ModelSettingsPage({ mode }: { mode: "setup" | "settings" }) {
  const [form, setForm] = useState<ModelSettingsFormState>();
  const [csrfToken, setCsrfToken] = useState("");
  const [busy, setBusy] = useState<"test" | "save">();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const { converter, checking, recheck } = useConverterStatus();
  const toast = useToast();

  useEffect(() => { try { const completed = consumeModelSettingsSave(window.sessionStorage); if (completed) setNotice(completed); } catch { /* Browser storage may be unavailable. */ } }, []);

  useEffect(() => {
    void apiFetch("/api/system/models", { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error();
      setCsrfToken(response.headers.get("x-csrf-token") ?? "");
      setForm(modelSettingsStateFromStatus(await response.json() as ModelSettingsStatus));
    }).catch(() => setError("无法读取模型设置，请确认本地服务正在运行。"));
  }, []);
  const checkParser = async () => {
    const status = (await recheck())?.status;
    if (status === "ready") toast.success("文档解析服务已就绪");
    else if (status === "starting") toast.info("文档解析服务正在启动，请稍后重试");
    else toast.warning(status === "unavailable" ? "文档解析服务暂不可用" : "无法读取文档解析服务状态");
  };

  const submit = async (action: "test" | "save") => {
    if (!form || !csrfToken) return;
    setBusy(action); setError(""); setNotice("");
    try {
      const payload = buildModelSettingsPayload(form);
      const response = await apiFetch(action === "test" ? "/api/system/models/test" : "/api/system/models", modelSettingsRequest(action === "test" ? "POST" : "PUT", csrfToken, payload));
      if (!response.ok) throw Object.assign(new Error("model-configuration-failed"), { reason: await modelConfigurationFailureReason(response) });
      setNotice(action === "test" ? "连接测试成功。" : "设置已安全保存。");
      if (action === "save") {
        const saved = await response.json() as ModelSettingsStatus & { restartRequired?: boolean; restartScheduled?: boolean; instanceId?: string };
        setForm(modelSettingsStateFromStatus(saved));
        if (saved.restartScheduled) {
          setNotice("设置已安全保存，Course Agent 正在重启。");
          const ready = await waitForRestartHealth({
            health: async () => { const health = await apiFetch("/api/health", { cache: "no-store" }); const state = await health.json() as { ok?: boolean; instanceId?: string }; return health.ok && state.ok === true && Boolean(state.instanceId) && state.instanceId !== saved.instanceId; },
            sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
          });
          if (!ready) throw new Error("restart-timeout");
          if (mode === "setup") window.location.assign("/");
          else {
            let remembered = false;
            try { remembered = rememberModelSettingsSave(window.sessionStorage); } catch { /* Keep the success message on this page instead. */ }
            if (remembered) window.location.assign("/settings/models");
            else setNotice("设置已生效，应用已重启。请点击“返回工作台并继续”开展业务。");
          }
        }
      }
    } catch (caught) {
      setError(caught instanceof Error && caught.message.includes("必填") ? caught.message : modelConfigurationFailureMessage((caught as { reason?: unknown })?.reason));
    } finally { setBusy(undefined); }
  };

  if (!form) {
    const LoadingWrapper = mode === "setup" ? "main" : "div";
    return <LoadingWrapper className="model-settings-page"><section><h1>{mode === "setup" ? "首次设置" : "模型设置"}</h1><p>{error || "正在读取安全配置…"}</p></section></LoadingWrapper>;
  }
  const PageWrapper = mode === "setup" ? "main" : "div";
  const updatePrimary = (field: "providerId" | "modelId" | "baseUrl" | "apiKey", value: string) => setForm({ ...form, primary: { ...form.primary, [field]: value } });
  const handleSubmit = (event: FormEvent) => { event.preventDefault(); void submit("save"); };
  return <PageWrapper className="model-settings-page">
    <header><div><p className="eyebrow">Course Agent</p><h1>{mode === "setup" ? "首次设置" : "模型设置"}</h1></div></header>
    <section className="model-settings-card">
      <div className="model-routing-note model-converter-status">
        <div>
          <strong role="status">PDF / Word 文档解析服务：{checking ? "正在检测…" : converter?.status === "ready" ? "已就绪" : converter?.status === "starting" ? "正在启动" : converter ? "暂不可用" : "无法读取状态"}</strong>
          {converter && <small>{converter.device === "cpu" ? "CPU 模式" : "自动加速"}</small>}
        </div>
        <button type="button" disabled={checking} onClick={() => void checkParser()}>重新检测</button>
        {!checking && converter?.status === "unavailable" && <p>请确认 Course Agent 已完成启动，再试一次。仍无法解析时，可先上传 Markdown 或 TXT 报告。</p>}
      </div>
      <p className="model-routing-note">启用视觉模型后，批改含图片或扫描件的作业时，系统会在读取到图片后自动切换至视觉模型进行识图分析。</p>
      <form onSubmit={handleSubmit}>
        <fieldset><legend>主模型（必填）</legend>
          <label>模型供应商<select value={form.primary.providerId} onChange={(event) => updatePrimary("providerId", event.target.value)}><option value="qwen-openai">通义千问 / Qwen</option><option value="openai">OpenAI 及兼容接口（自动适配）</option></select></label>
          <label>模型名称（Model ID）<input required value={form.primary.modelId} onChange={(event) => updatePrimary("modelId", event.target.value)} /></label>
          <label>接口地址（Base URL）<input required type="url" value={form.primary.baseUrl} onChange={(event) => updatePrimary("baseUrl", event.target.value)} /></label>
          <label>访问密钥（API Key）<input required={!form.primary.configured} type="password" autoComplete="new-password" value={form.primary.apiKey} placeholder={form.primary.configured ? "已安全保存；留空表示保持不变" : form.primary.legacyConfigured ? "当前服务已就绪；修改并保存设置时需重新输入 API Key" : "请输入 API Key"} onChange={(event) => updatePrimary("apiKey", event.target.value)} /></label>
        </fieldset>
        <fieldset><legend>视觉模型（可选）</legend>
          <label className="model-inline"><input type="checkbox" checked={form.visionEnabled} onChange={(event) => setForm({ ...form, visionEnabled: event.target.checked })} />启用视觉模型</label>
          {form.visionEnabled && <>
            <label>视觉模型名称（Model ID）<input required value={form.visionModelId} onChange={(event) => setForm({ ...form, visionModelId: event.target.value })} /></label>
            <label className="model-inline"><input type="checkbox" checked={form.visionUsesPrimaryCredentials} onChange={(event) => setForm({ ...form, visionUsesPrimaryCredentials: event.target.checked })} />复用主模型的 Base URL 与 API Key</label>
            {!form.visionUsesPrimaryCredentials && <>
              <label>视觉模型供应商<select value={form.visionProviderId} onChange={(event) => setForm({ ...form, visionProviderId: event.target.value })}><option value="qwen-openai">通义千问 / Qwen</option><option value="openai">OpenAI 及兼容接口（自动适配）</option></select></label>
              <label>接口地址（Base URL）<input required type="url" value={form.visionBaseUrl} onChange={(event) => setForm({ ...form, visionBaseUrl: event.target.value })} /></label>
              <label>访问密钥（API Key）<input required={!form.visionConfigured} type="password" autoComplete="new-password" value={form.visionApiKey} placeholder={form.visionConfigured ? "已安全保存；留空表示保持不变" : "请输入视觉 API Key"} onChange={(event) => setForm({ ...form, visionApiKey: event.target.value })} /></label>
            </>}
          </>}
        </fieldset>
        {error && <p className="model-error" role="alert">{error}</p>}
        {notice && <p className="model-success" role="status">{notice}{notice.includes("设置已生效") && <> <a href="/">返回工作台并继续</a></>}</p>}
        <div className="model-actions"><button type="button" disabled={Boolean(busy)} onClick={() => void submit("test")}>{busy === "test" ? "测试中…" : "测试连接"}</button><button type="submit" disabled={Boolean(busy)}>{busy === "save" ? "保存中…" : "保存设置"}</button></div>
      </form>
    </section>
    <aside className="model-about" aria-label="关于与第三方组件"><strong>关于与第三方组件</strong><p>文档解析能力由 Docling 提供；完整第三方许可证随发布包提供。</p></aside>
  </PageWrapper>;
}

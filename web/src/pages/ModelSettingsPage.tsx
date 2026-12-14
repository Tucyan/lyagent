import { useEffect, useState, type FormEvent } from "react";
import { apiFetch } from "../lib/api";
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
  const [converter, setConverter] = useState<{ provider: "local" | "docling"; status: string; device: "in-process" | "auto" | "cpu" }>();
  const [checkingConverter, setCheckingConverter] = useState(false);

  const refreshRuntimeStatus = async () => {
    setCheckingConverter(true);
    try {
      const response = await apiFetch("/api/system/runtime", { cache: "no-store" });
      if (!response.ok) return;
      const value = await response.json() as { converter?: { provider: "local" | "docling"; status: string; device: "in-process" | "auto" | "cpu" } };
      setConverter(value?.converter);
    } catch {
      // Ignore transient runtime check errors.
    } finally {
      setCheckingConverter(false);
    }
  };

  useEffect(() => { try { const completed = consumeModelSettingsSave(window.sessionStorage); if (completed) setNotice(completed); } catch { /* Browser storage may be unavailable. */ } }, []);

  useEffect(() => {
    void apiFetch("/api/system/models", { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error();
      setCsrfToken(response.headers.get("x-csrf-token") ?? "");
      setForm(modelSettingsStateFromStatus(await response.json() as ModelSettingsStatus));
    }).catch(() => setError("无法读取模型设置，请确认本地服务正在运行。"));
  }, []);
  useEffect(() => { void refreshRuntimeStatus(); }, []);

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
      {converter && <div className="model-routing-note" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <span>Word / PPTX / PDF 文档解析引擎：{converter.status === "ready" ? "已就绪" : converter.status === "starting" ? "正在启动" : "暂不可用"}（{converter.device === "in-process" ? "内置轻量模式" : converter.device === "cpu" ? "兼容模式" : "自动性能加速"}）</span>
        <button type="button" className="text-button" disabled={checkingConverter} onClick={() => void refreshRuntimeStatus()}>{checkingConverter ? "检查中…" : "刷新状态"}</button>
      </div>}
      <p className="model-routing-note">说明：文本对话由主模型处理；若启用视觉模型，批改包含图片的学生作业时将自动调用视觉模型识图。</p>
      <form onSubmit={handleSubmit}>
        <fieldset><legend>主模型（必填）</legend>
          <label>模型供应商<select value={form.primary.providerId} onChange={(event) => updatePrimary("providerId", event.target.value)}><option value="qwen-openai">通义千问（Qwen）</option><option value="openai">OpenAI 兼容接口（按网址自动识别）</option></select></label>
          <label>模型 ID<input required value={form.primary.modelId} onChange={(event) => updatePrimary("modelId", event.target.value)} /></label>
          <label>服务地址（Base URL）<input required type="url" value={form.primary.baseUrl} onChange={(event) => updatePrimary("baseUrl", event.target.value)} /></label>
          <label>访问密钥（API Key）<input required={!form.primary.configured} type="password" autoComplete="new-password" value={form.primary.apiKey} placeholder={form.primary.configured ? "已安全保存；留空表示保持不变" : form.primary.legacyConfigured ? "当前服务已就绪；修改并保存设置时需重新输入访问密钥" : "请输入 API Key"} onChange={(event) => updatePrimary("apiKey", event.target.value)} /></label>
        </fieldset>
        <fieldset><legend>视觉模型（可选，用于识别作业中的截图或手写图片）</legend>
          <label className="model-inline"><input type="checkbox" checked={form.visionEnabled} onChange={(event) => setForm({ ...form, visionEnabled: event.target.checked })} />启用视觉模型</label>
          {form.visionEnabled && <>
            <label>视觉模型 ID<input required value={form.visionModelId} onChange={(event) => setForm({ ...form, visionModelId: event.target.value })} /></label>
            <label className="model-inline"><input type="checkbox" checked={form.visionUsesPrimaryCredentials} onChange={(event) => setForm({ ...form, visionUsesPrimaryCredentials: event.target.checked })} />复用主模型的服务地址与密钥</label>
            {!form.visionUsesPrimaryCredentials && <>
              <label>视觉模型供应商<select value={form.visionProviderId} onChange={(event) => setForm({ ...form, visionProviderId: event.target.value })}><option value="qwen-openai">通义千问（Qwen）</option><option value="openai">OpenAI 兼容接口（按网址自动识别）</option></select></label>
              <label>视觉模型服务地址（Base URL）<input required type="url" value={form.visionBaseUrl} onChange={(event) => setForm({ ...form, visionBaseUrl: event.target.value })} /></label>
              <label>视觉模型密钥（API Key）<input required={!form.visionConfigured} type="password" autoComplete="new-password" value={form.visionApiKey} placeholder={form.visionConfigured ? "已安全保存；留空表示保持不变" : "请输入视觉 API Key"} onChange={(event) => setForm({ ...form, visionApiKey: event.target.value })} /></label>
            </>}
          </>}
        </fieldset>
        {error && <p className="model-error" role="alert">{error}</p>}
        {notice && <p className="model-success" role="status">{notice}{notice.includes("设置已生效") && <> <a href="/">返回工作台并继续</a></>}</p>}
        <div className="model-actions"><button type="button" disabled={Boolean(busy)} onClick={() => void submit("test")}>{busy === "test" ? "测试中…" : "测试连接"}</button><button type="submit" disabled={Boolean(busy)}>{busy === "save" ? "保存中…" : "保存设置"}</button></div>
      </form>
    </section>
    <aside className="model-about" aria-label="关于与第三方组件"><strong>关于与第三方组件</strong><p>文档解析能力由内置 MuPDF 与 fflate 引擎提供，Word 原件预览由 docx-preview 提供；完整第三方许可证随发布包提供。</p></aside>
  </PageWrapper>;
}

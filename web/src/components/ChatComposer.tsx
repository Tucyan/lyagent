import { useEffect, useRef } from "react";

export function ChatComposer({
  value,
  onChange,
  onSend,
  onStop,
  allowWebSearch,
  onAllowWebSearchChange,
  webSearchEnabled = true,
  disabled,
  placeholder,
  streaming,
}: {
  value: string;
  onChange(value: string): void;
  onSend(): void;
  onStop(): void;
  allowWebSearch: boolean;
  onAllowWebSearchChange(value: boolean): void;
  webSearchEnabled?: boolean;
  disabled: boolean;
  placeholder: string;
  streaming: boolean;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "auto";
    const maxHeight = 180;
    element.style.height = `${Math.min(element.scrollHeight, maxHeight)}px`;
    element.style.overflowY = element.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [value]);
  return <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); onSend(); }}>
    <textarea
      ref={input}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled || streaming}
      placeholder={placeholder}
      aria-label="课程问题"
      rows={1}
      style={{ overflowY: "hidden" }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        if (!disabled && !streaming && value.trim()) onSend();
      }}
    />
    <label
      className="web-search-toggle"
      title={
        webSearchEnabled
          ? "仅在课程资料未覆盖且需要外部或最新公开信息时由模型按需检索网页；课程内部规定与讲义仍以已发布资料为准"
          : "系统配置已关闭联网搜索（需在 workspace/config/app.json 开启 webSearch.enabled）"
      }
    >
      <input
        type="checkbox"
        checked={webSearchEnabled && allowWebSearch}
        onChange={(event) => onAllowWebSearchChange(event.target.checked)}
        disabled={disabled || streaming || !webSearchEnabled}
      />
      {webSearchEnabled ? "联网搜索" : "联网已关闭"}
    </label>
    {streaming ? <button type="button" className="stop-button" onClick={onStop}>停止生成</button> : <button type="submit" disabled={disabled || !value.trim()}>发送</button>}
  </form>;
}

import { useId, useRef, useState } from "react";

export const DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT = 85;
export const DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT = 70;
export const AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY = "grading-auto-confirm-custom-config";

export type AutoConfirmApplyMode = "once" | "persistent";

export interface AutoConfirmThresholdsPercent {
  overallPercent: number;
  minimumPercent: number;
}

export interface AutoConfirmControlState {
  enabled: boolean;
  overallThreshold: number;
  minimumThreshold: number;
  applyMode: AutoConfirmApplyMode;
  customSavedEnabled: boolean;
}

function isValidPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

function safeStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // Ignore storage write errors in restricted browser environments.
  }
}

function safeStorageRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors in restricted browser environments.
  }
}

export function readPersistedAutoConfirmThresholds(): AutoConfirmThresholdsPercent | undefined {
  const raw = safeStorageGet(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<AutoConfirmThresholdsPercent>;
    if (isValidPercent(parsed.overallPercent) && isValidPercent(parsed.minimumPercent)) {
      return {
        overallPercent: parsed.overallPercent,
        minimumPercent: parsed.minimumPercent,
      };
    }
  } catch {
    // Ignore malformed JSON in localStorage.
  }
  return undefined;
}

export function readInitialAutoConfirmControlState(enabledStorageKey: string): AutoConfirmControlState {
  const persisted = readPersistedAutoConfirmThresholds();
  const enabled = safeStorageGet(enabledStorageKey) === "true";
  if (persisted) {
    return {
      enabled,
      overallThreshold: persisted.overallPercent / 100,
      minimumThreshold: persisted.minimumPercent / 100,
      applyMode: "persistent",
      customSavedEnabled: true,
    };
  }
  return {
    enabled,
    overallThreshold: DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT / 100,
    minimumThreshold: DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT / 100,
    applyMode: "once",
    customSavedEnabled: false,
  };
}

function parsePercentInput(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) return undefined;
  return parsed;
}

export function HighConfidenceAutoConfirmControl({
  scopeHintPrefix,
  enabledStorageKey,
  checkboxName,
  value,
  onChange,
  className = "",
}: {
  scopeHintPrefix: string;
  enabledStorageKey: string;
  checkboxName?: string;
  value: AutoConfirmControlState;
  onChange: (next: AutoConfirmControlState) => void;
  className?: string;
}) {
  const instanceId = useId();
  const [expanded, setExpanded] = useState(false);
  const activeOverallPercent = Math.round(value.overallThreshold * 100);
  const activeMinimumPercent = Math.round(value.minimumThreshold * 100);
  const [overallInput, setOverallInput] = useState(() => String(activeOverallPercent));
  const [minimumInput, setMinimumInput] = useState(() => String(activeMinimumPercent));
  const [validationError, setValidationError] = useState("");
  const initialSnapshotRef = useRef<{
    persisted: AutoConfirmThresholdsPercent | undefined;
    enabledRaw: string | null;
  }>({
    persisted: readPersistedAutoConfirmThresholds(),
    enabledRaw: safeStorageGet(enabledStorageKey),
  });

  const persistSnapshotRestore = () => {
    const { persisted, enabledRaw } = initialSnapshotRef.current;
    if (persisted) {
      safeStorageSet(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY, JSON.stringify(persisted));
    } else {
      safeStorageRemove(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY);
    }
    if (enabledRaw === null) {
      safeStorageRemove(enabledStorageKey);
    } else {
      safeStorageSet(enabledStorageKey, enabledRaw);
    }
  };

  const commitPersistent = (overallPercent: number, minimumPercent: number, enabled: boolean) => {
    const payload = { overallPercent, minimumPercent };
    safeStorageSet(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY, JSON.stringify(payload));
    safeStorageSet(enabledStorageKey, String(enabled));
    initialSnapshotRef.current = {
      persisted: payload,
      enabledRaw: String(enabled),
    };
  };

  const handleMainToggle = (checked: boolean) => {
    if (!value.customSavedEnabled || value.applyMode === "persistent") {
      safeStorageSet(enabledStorageKey, String(checked));
      initialSnapshotRef.current.enabledRaw = String(checked);
    }
    onChange({
      ...value,
      enabled: checked,
    });
  };

  const applyThresholdInputs = (
    nextOverallRaw: string,
    nextMinimumRaw: string,
    nextCustomSavedEnabled: boolean,
    nextMode: AutoConfirmApplyMode,
    nextEnabled: boolean,
  ) => {
    const parsedOverall = parsePercentInput(nextOverallRaw);
    const parsedMinimum = parsePercentInput(nextMinimumRaw);
    if (parsedOverall === undefined || parsedMinimum === undefined) {
      setValidationError("请输入 0 到 100 之间的整数百分比");
      return false;
    }
    setValidationError("");
    if (nextCustomSavedEnabled && nextMode === "persistent") {
      commitPersistent(parsedOverall, parsedMinimum, nextEnabled);
    }
    onChange({
      enabled: nextEnabled,
      overallThreshold: parsedOverall / 100,
      minimumThreshold: parsedMinimum / 100,
      applyMode: nextMode,
      customSavedEnabled: nextCustomSavedEnabled,
    });
    return true;
  };

  const handleThresholdInputChange = (field: "overall" | "minimum", raw: string) => {
    const nextOverallRaw = field === "overall" ? raw : overallInput;
    const nextMinimumRaw = field === "minimum" ? raw : minimumInput;
    if (field === "overall") setOverallInput(raw);
    else setMinimumInput(raw);

    const parsedOverall = parsePercentInput(nextOverallRaw);
    const parsedMinimum = parsePercentInput(nextMinimumRaw);
    if (parsedOverall === undefined || parsedMinimum === undefined) {
      setValidationError("请输入 0 到 100 之间的整数百分比");
      return;
    }
    setValidationError("");
    if (value.customSavedEnabled) {
      if (value.applyMode === "persistent") {
        commitPersistent(parsedOverall, parsedMinimum, value.enabled);
      }
      onChange({
        ...value,
        overallThreshold: parsedOverall / 100,
        minimumThreshold: parsedMinimum / 100,
      });
    }
  };

  const handleToggleSaveAndEnable = (checked: boolean) => {
    if (checked) {
      applyThresholdInputs(overallInput, minimumInput, true, value.applyMode, true);
      return;
    }
    setValidationError("");
    safeStorageRemove(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY);
    const fallbackEnabled = value.applyMode === "persistent"
      ? value.enabled
      : safeStorageGet(enabledStorageKey) === "true";
    initialSnapshotRef.current = {
      persisted: undefined,
      enabledRaw: safeStorageGet(enabledStorageKey),
    };
    setOverallInput(String(DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT));
    setMinimumInput(String(DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT));
    onChange({
      enabled: fallbackEnabled,
      overallThreshold: DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT / 100,
      minimumThreshold: DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT / 100,
      applyMode: value.applyMode,
      customSavedEnabled: false,
    });
  };

  const handleModeChange = (nextMode: AutoConfirmApplyMode) => {
    if (value.customSavedEnabled) {
      if (nextMode === "persistent") {
        const applied = applyThresholdInputs(overallInput, minimumInput, true, "persistent", value.enabled);
        if (!applied) return;
        return;
      }
      persistSnapshotRestore();
    }
    onChange({
      ...value,
      applyMode: nextMode,
    });
  };

  const handleResetDefault = () => {
    const defaultOverall = String(DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT);
    const defaultMinimum = String(DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT);
    setOverallInput(defaultOverall);
    setMinimumInput(defaultMinimum);
    setValidationError("");
    if (value.customSavedEnabled && value.applyMode === "persistent") {
      commitPersistent(
        DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT,
        DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT,
        value.enabled,
      );
    }
    if (value.customSavedEnabled) {
      onChange({
        ...value,
        overallThreshold: DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT / 100,
        minimumThreshold: DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT / 100,
      });
    }
  };

  const isModifiedFromDefault = activeOverallPercent !== DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT
    || activeMinimumPercent !== DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT
    || overallInput.trim() !== String(DEFAULT_AUTO_CONFIRM_OVERALL_PERCENT)
    || minimumInput.trim() !== String(DEFAULT_AUTO_CONFIRM_MINIMUM_PERCENT);

  return (
    <div className={`auto-confirm-card${expanded ? " is-expanded" : ""}${value.enabled ? " is-enabled" : ""}${className ? ` ${className}` : ""}`}>
      {checkboxName && (
        <>
          <input type="hidden" name="autoConfirmOverallThreshold" value={String(activeOverallPercent / 100)} />
          <input type="hidden" name="autoConfirmMinimumThreshold" value={String(activeMinimumPercent / 100)} />
        </>
      )}
      <div className="auto-confirm-header">
        <label className="inline-check inline-check-with-hint auto-confirm-main-check">
          <input
            name={checkboxName}
            type="checkbox"
            value="true"
            checked={value.enabled}
            onChange={(event) => handleMainToggle(event.target.checked)}
          />
          <span>
            <span className="auto-confirm-title-row">
              <strong>高置信度结果自动复核确认</strong>
              {value.customSavedEnabled && (
                <span className="auto-confirm-custom-badge">
                  {value.applyMode === "persistent" ? "自定义 · 持续应用" : "自定义 · 仅一次"}
                </span>
              )}
            </span>
            <small className="auto-confirm-summary-hint">
              {scopeHintPrefix}整体置信度 ≥ {activeOverallPercent}%、单项 ≥ {activeMinimumPercent}%、无低置信度项、无复核提示或警告且未等待教师回答时自动确认。
            </small>
          </span>
        </label>
        <button
          type="button"
          className={`auto-confirm-fold-toggle${expanded ? " is-open" : ""}`}
          aria-expanded={expanded}
          aria-label={expanded ? "收起高置信度自定义条件" : "展开自定义高置信度条件"}
          title={expanded ? "收起自定义条件" : "展开修改自动确认条件数值"}
          onClick={() => setExpanded((current) => !current)}
        >
          <svg
            className="auto-confirm-fold-icon"
            viewBox="0 0 20 20"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M5 7.5 10 12.5 15 7.5" />
          </svg>
        </button>
      </div>

      {expanded && (
        <div className="auto-confirm-panel">
          <div className="auto-confirm-threshold-grid">
            <label className="auto-confirm-number-field">
              <span>整体置信度下限（%）</span>
              <div className="auto-confirm-number-input-wrap">
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  aria-label="整体置信度下限（%）"
                  value={overallInput}
                  onChange={(event) => handleThresholdInputChange("overall", event.target.value)}
                  onBlur={() => {
                    const parsed = parsePercentInput(overallInput);
                    if (parsed !== undefined) setOverallInput(String(parsed));
                  }}
                />
                <span className="auto-confirm-unit" aria-hidden="true">%</span>
              </div>
            </label>
            <label className="auto-confirm-number-field">
              <span>单项置信度下限（%）</span>
              <div className="auto-confirm-number-input-wrap">
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  aria-label="单项置信度下限（%）"
                  value={minimumInput}
                  onChange={(event) => handleThresholdInputChange("minimum", event.target.value)}
                  onBlur={() => {
                    const parsed = parsePercentInput(minimumInput);
                    if (parsed !== undefined) setMinimumInput(String(parsed));
                  }}
                />
                <span className="auto-confirm-unit" aria-hidden="true">%</span>
              </div>
            </label>
          </div>

          {validationError && (
            <p className="auto-confirm-error" role="alert">
              {validationError}
            </p>
          )}

          <div className="auto-confirm-custom-actions">
            <label className="inline-check auto-confirm-save-check">
              <input
                type="checkbox"
                checked={value.customSavedEnabled}
                onChange={(event) => handleToggleSaveAndEnable(event.target.checked)}
              />
              <span>保存自定义配置并启用该配置</span>
            </label>

            <div className="auto-confirm-mode-group" role="radiogroup" aria-label="自定义配置应用范围">
              <label className={`inline-check auto-confirm-mode-option${value.applyMode === "once" ? " is-selected" : ""}`}>
                <input
                  type="radio"
                  name={`${instanceId}-apply-mode`}
                  value="once"
                  checked={value.applyMode === "once"}
                  onChange={() => handleModeChange("once")}
                />
                <span>仅一次</span>
              </label>
              <label className={`inline-check auto-confirm-mode-option${value.applyMode === "persistent" ? " is-selected" : ""}`}>
                <input
                  type="radio"
                  name={`${instanceId}-apply-mode`}
                  value="persistent"
                  checked={value.applyMode === "persistent"}
                  onChange={() => handleModeChange("persistent")}
                />
                <span>持续应用</span>
              </label>
              {isModifiedFromDefault && (
                <button
                  type="button"
                  className="auto-confirm-reset-btn"
                  onClick={handleResetDefault}
                >
                  恢复默认 (85% / 70%)
                </button>
              )}
            </div>
          </div>

          <p className="auto-confirm-panel-note">
            {value.customSavedEnabled
              ? value.applyMode === "persistent"
                ? `已启用自定义配置（持续应用）：整体 ≥ ${activeOverallPercent}%、单项 ≥ ${activeMinimumPercent}%。`
                : `已启用自定义配置（仅一次）：本次创建将使用整体 ≥ ${activeOverallPercent}%、单项 ≥ ${activeMinimumPercent}%。`
              : "调整数值后，勾选「保存自定义配置并启用该配置」并选择应用范围即可生效。"}
          </p>
        </div>
      )}
    </div>
  );
}

import { RubricDocument, RubricEditor } from "../RubricPreviewEditor.js";
import { rubricProblemMessage } from "../../lib/api.js";
import { rubricManualSaveValidationError, rubricProblemTargetKey } from "../../pages/rubric-page-model.js";
import type { RubricDesigner } from "./useRubricDesigner.js";

export function RubricPreviewPanel({
  editing,
  draft,
  previewVersion,
  editedRubric,
  previewRubric,
  previewFullscreen,
  selectedFrozen,
  versions,
  setPreviewVersion,
  setEditing,
  setValidation,
  levelToggleState,
  rubricDocRef,
  setEditedRubric,
  setEditFocusTarget,
  setNotice,
  setFullscreenMode,
  editFocusTarget,
  setLevelToggleState,
  assignment,
  submitting,
  saveManualDraft,
  validateForFreeze,
  freezeReady,
  freezeDraft,
  validation,
  frozenWithoutDraft,
  createRevision,
  selectedAssignmentId,
}: RubricDesigner["preview"]) {
  const hasUnsavedEdits = Boolean(
    editing &&
    draft &&
    previewVersion === "draft" &&
    editedRubric &&
    JSON.stringify(editedRubric) !== JSON.stringify(draft.rubric),
  );
  const manualSaveError =
    editing && draft && previewVersion === "draft" && editedRubric
      ? rubricManualSaveValidationError(editedRubric)
      : undefined;
  const showPreviewDocument = Boolean(
    previewRubric && (!editing || !draft || previewVersion !== "draft" || previewFullscreen),
  );
  return (
    <aside className={`rubric-preview-panel ${previewFullscreen ? "fullscreen" : ""}`} aria-label="评分表预览">
      <div className="rubric-preview-toolbar">
        <div>
          <h2>{editing && previewFullscreen ? "评分表双栏编辑" : "评分表预览"}</h2>
          <span title={selectedFrozen ? "只有冻结版本才允许被正式应用于批改" : undefined}>
            {previewVersion === "draft" && draft
              ? `可编辑草稿 v${draft.version}`
              : selectedFrozen
                ? `冻结版本 v${selectedFrozen.version}`
                : "尚无草稿"}
          </span>
          {hasUnsavedEdits && <em className="rubric-unsaved-pill">有未保存修改</em>}
        </div>
        <div>
          {(draft || versions.length > 0) && (
            <select
              aria-label="选择预览版本"
              value={previewVersion}
              onChange={(event) => {
                const value = event.target.value;
                setPreviewVersion(value === "draft" ? "draft" : Number(value));
                setEditing(false);
                setValidation(undefined);
              }}
            >
              <option value="draft" disabled={!draft}>
                当前草稿{draft ? ` v${draft.version}` : "（无）"}
              </option>
              {versions.map((version) => (
                <option value={version.version} key={version.version}>
                  冻结版本 v{version.version}
                </option>
              ))}
            </select>
          )}
          {showPreviewDocument && levelToggleState.total > 0 && (
            <button
              type="button"
              className="rubric-expand-all-btn"
              onClick={() => rubricDocRef.current?.toggleAllLevels()}
            >
              {levelToggleState.allExpanded ? "收起全部细则" : `展开全部细则 (${levelToggleState.total})`}
            </button>
          )}
          {draft && previewVersion === "draft" && (
            <button
              type="button"
              onClick={() => {
                const nextEditing = !editing;
                setEditing(nextEditing);
                setEditedRubric(structuredClone(draft.rubric));
                setEditFocusTarget(undefined);
                setValidation(undefined);
                setNotice(
                  nextEditing
                    ? previewFullscreen
                      ? "已进入全屏双栏编辑模式。"
                      : `正在编辑草稿 v${draft.version}。`
                    : `当前为可编辑草稿 v${draft.version}。`,
                );
              }}
            >
              {editing ? "查看预览" : "人工编辑"}
            </button>
          )}
          <button type="button" onClick={() => setFullscreenMode(!previewFullscreen)}>
            {previewFullscreen ? "退出全屏" : editing ? "全屏双栏编辑" : "全屏预览"}
          </button>
        </div>
      </div>
      <div className="rubric-preview-body">
        {previewRubric ? (
          editing && draft && previewVersion === "draft" && editedRubric ? (
            previewFullscreen ? (
              <div className="rubric-fullscreen-edit-split">
                <div className="rubric-fullscreen-edit-pane">
                  <RubricEditor
                    rubric={editedRubric}
                    onChange={setEditedRubric}
                    {...(editFocusTarget ? { focusTarget: editFocusTarget } : {})}
                  />
                </div>
                <div className="rubric-fullscreen-preview-pane">
                  <div className="rubric-fullscreen-preview-tip">
                    点击任意项目右上角“✎ 编辑”可快速定位并展开对应编辑项
                  </div>
                  <RubricDocument
                    rubric={editedRubric}
                    docRef={rubricDocRef}
                    onLevelToggleStateChange={setLevelToggleState}
                    {...(editFocusTarget ? { activeTargetKey: editFocusTarget.key } : {})}
                    onSelectTarget={(key) =>
                      setEditFocusTarget((prev) => ({ key, nonce: (prev?.nonce ?? 0) + 1 }))
                    }
                  />
                </div>
              </div>
            ) : (
              <RubricEditor
                rubric={editedRubric}
                onChange={setEditedRubric}
                {...(editFocusTarget ? { focusTarget: editFocusTarget } : {})}
              />
            )
          ) : (
            <RubricDocument
              rubric={previewRubric}
              docRef={rubricDocRef}
              onLevelToggleStateChange={setLevelToggleState}
            />
          )
        ) : (
          <div className="rubric-preview-empty">
            <strong>{assignment ? "等待评分表草稿" : "尚未开始设计"}</strong>
            <p>
              {assignment
                ? "选择评分制度后，Agent 生成的草稿会显示在这里。"
                : "创建会话后，可在这里预览、编辑和冻结评分表。"}
            </p>
          </div>
        )}
      </div>
      {draft && previewVersion === "draft" && (
        <footer className="rubric-preview-actions">
          {editing ? (
            <>
              {manualSaveError ? (
                <small className="inline-requirement-hint">{manualSaveError}</small>
              ) : (
                hasUnsavedEdits && <small>修改后请记得点击保存，保存后才会更新草稿版本。</small>
              )}
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setEditedRubric(structuredClone(draft.rubric));
                  setEditFocusTarget(undefined);
                  setValidation(undefined);
                  setNotice(`已取消未保存修改，当前为草稿 v${draft.version}。`);
                }}
              >
                取消修改
              </button>
              <button
                className="primary-button"
                type="button"
                disabled={submitting || Boolean(manualSaveError)}
                onClick={() => void saveManualDraft()}
              >
                保存人工修改
              </button>
            </>
          ) : (
            <>
              <button type="button" disabled={submitting} onClick={() => void validateForFreeze()}>
                校验并准备冻结
              </button>
              {freezeReady && (
                <button
                  className="primary-button"
                  type="button"
                  disabled={submitting}
                  onClick={() => void freezeDraft()}
                >
                  确认冻结为正式版本
                </button>
              )}
            </>
          )}
          {validation && (
            <div className={`rubric-validation ${validation.errors.length ? "error" : "success"}`}>
              <strong>{validation.errors.length ? `${validation.errors.length} 个错误` : "校验通过"}</strong>
              {[...validation.errors, ...validation.warnings].map((problem, index) => {
                const targetKey = rubricProblemTargetKey(draft?.rubric, problem.path);
                return targetKey ? (
                  <p key={`${problem.code}-${index}`}>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        if (draft) {
                          setEditedRubric(structuredClone(draft.rubric));
                          setEditing(true);
                          setEditFocusTarget((prev) => ({ key: targetKey, nonce: (prev?.nonce ?? 0) + 1 }));
                        }
                      }}
                    >
                      {rubricProblemMessage(problem)}（点击定位）
                    </button>
                  </p>
                ) : (
                  <p key={`${problem.code}-${index}`}>{rubricProblemMessage(problem)}</p>
                );
              })}
            </div>
          )}
        </footer>
      )}
      {selectedFrozen && (
        <footer className="rubric-preview-actions frozen-footer">
          {!(frozenWithoutDraft && versions[0] && selectedFrozen.version === versions[0].version) ? (
            <button
              className="primary-button"
              type="button"
              disabled={submitting || Boolean(draft)}
              onClick={() => void createRevision(selectedFrozen.version)}
            >
              基于 v{selectedFrozen.version} 创建修订
            </button>
          ) : (
            <span className="rubric-frozen-footer-note">
              已定稿版本 v{selectedFrozen.version} · 可用于单份或批量批改
            </span>
          )}
          <div className="rubric-export-links">
            <a
              href={`/api/rubrics/assignments/${selectedAssignmentId}/versions/${selectedFrozen.version}/export.md`}
              download
            >
              导出 Markdown
            </a>
            <a
              href={`/api/rubrics/assignments/${selectedAssignmentId}/versions/${selectedFrozen.version}/export.json`}
              download
            >
              导出 JSON
            </a>
          </div>
        </footer>
      )}
    </aside>
  );
}

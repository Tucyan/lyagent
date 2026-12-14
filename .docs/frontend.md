# 前端开发

教师侧从 [App.tsx](../web/src/App.tsx) 和 [API 客户端](../web/src/lib/api.ts)进入。学生侧使用独立的 [App.tsx](../web-student/src/App.tsx)、[页面目录](../web-student/src/pages/)和[请求封装](../web-student/src/lib/api.ts)。两端的启动端口与代理见[本地开发](development.md)。

## 启动与导航

教师工作台启动时读取 `/api/system/models` 的安全摘要。主模型未配置则转到 `/setup`。首次设置与 `/settings/models` 共用[设置表单](../web/src/pages/ModelSettingsPage.tsx)。

同源页面使用 [History 导航](../web/src/lib/app-navigation.ts)并响应浏览器前进后退，避免切换会话时重新挂载设置检查。API 下载、外部链接及保存设置后重启保留原生导航。新增教师路由时同时检查 [SPA 直接访问](../src/api/web-assets.ts)、[路由测试](../tests/ui/web-assets.test.ts)及[侧栏导航](../tests/ui/teacher-sidebar-navigation.test.tsx)。

教师总览和模型设置、学生身份页面随入口加载，其余业务页通过 `React.lazy` 加载。DOCX 原件获取后才导入 [docx-preview](../web/src/components/grading/OriginalDocumentPreview.tsx)。调整路由后按[性能测量方法](testing.md#性能测量)比较首屏实际加载量。

[批改对话](../web/src/components/grading/GradingConversation.tsx)维护历史消息、实时消息、步骤时间线和评分摘要，配套[独立样式](../web/src/styles/grading-conversation.css)。会话切换、请求归属和是否允许回答由主页面控制。

## 教师页面与状态

| 路由和实现 | 修改后优先核对 |
|---|---|
| [首页](../web/src/pages/DashboardPage.tsx) `/` | 空工作区、课程切换、归档与删除保护、待复核入口、计数及损坏课程隔离 |
| [课程资料](../web/src/pages/KnowledgeLibraryPage.tsx) `/knowledge` | `course` 定位、拖拽与在线新建、编辑保护、重命名与移动后正文保留 |
| [课程答疑](../web/src/pages/CourseQaPage.tsx) `/qa` | `course` 和 `session`、未选课与尚未发布的区别、引用抽屉、切换后迟到的原文响应 |
| [评分表](../web/src/pages/RubricPage.tsx) `/rubrics` | 预览分栏、展开档位、总分校验、取消编辑清理错误、咨询不改草稿 |
| [单份批改](../web/src/pages/GradingPage.tsx) `/grading` | 上传保留、名称与解析状态轮询、等待教师、批次归属、修订与事件恢复 |
| [批量批改](../web/src/pages/GradingBatchPage.tsx) `/grading/batches` | 全部或当前标准筛选、恢复上传草稿、计数同步、逐项失败与重试 |
| [批次复核](../web/src/pages/GradingBatchReviewPage.tsx) `/grading/batches/review` | `batch` 和 `session` 定位、排序与前进后退、保存中禁止切换、返回原批次 |
| [成绩导出](../web/src/pages/GradingExportPage.tsx) `/grading/exports` | 批次、标准与学生筛选，跨标准明细、行列勾选、预览与下载一致，`from=grading` 或 `from=batch` 快捷返回 |

### 页面内部分工

- 评分表由[设计状态](../web/src/components/rubric/useRubricDesigner.ts)协调[第一步表单](../web/src/components/rubric/useRubricStepOneForm.ts)、[预览状态](../web/src/components/rubric/useRubricPreviewState.ts)与[共享类型](../web/src/components/rubric/rubric-types.ts)，驱动[设计面板](../web/src/components/rubric/RubricDesignPanel.tsx)和[预览面板](../web/src/components/rubric/RubricPreviewPanel.tsx)。修改档位或计分时核对[编辑模型](../web/src/components/rubric/editor-model.ts)与[文档展示](../web/src/components/rubric/RubricDocument.tsx)。
- 单份批改页管理会话切换和请求归属。[会话导航](../web/src/components/grading/GradingNavigation.tsx)、[上传面板](../web/src/components/grading/NewSessionPanel.tsx)和[复核预览](../web/src/components/grading/GradingPreview.tsx)分别管理对应交互。
- 批量批改页由[创建表单](../web/src/components/grading/BatchGuidedCreateForm.tsx)、[上传草稿面板](../web/src/components/grading/BatchUploadDraftPanel.tsx)与[执行监控面板](../web/src/components/grading/BatchExecutionPanel.tsx)分担视图；批次复核页拆分为[学生侧栏](../web/src/components/grading/BatchReviewSidebar.tsx)与[复核工作区](../web/src/components/grading/BatchReviewWorkspacePane.tsx)，共用[批次类型](../web/src/components/grading/batch-types.ts)。
- 课程资料由[工作区状态](../web/src/components/knowledge/useKnowledgeWorkspace.ts)协调[版本与同步状态](../web/src/components/knowledge/useKnowledgeReleases.ts)和[草稿树与编辑状态](../web/src/components/knowledge/useKnowledgeDraftEditor.ts)，请求封装见[资料请求](../web/src/components/knowledge/knowledge-requests.ts)。
- 学生端的[教师管理页](../web-student/src/pages/TeacherAdminPage.tsx)通过[配额面板](../web-student/src/components/QuotaPanel.tsx)展示与调整配额。

## 跨页面交互

- [侧栏](../web/src/components/AdminShell.tsx)优先采用用户保存的展开偏好，无偏好时用入口默认值。切换页面保留手动选择，长课程名可在列表查看全称。
- [异步状态](../web/src/lib/async-state.ts)与 [SSE 消费](../web/src/lib/consume-sse.ts)要核对请求归属。过期响应不能覆盖新会话、清空新草稿指针或重置未保存编辑。区分断线与[显式停止](architecture.md#请求结束与任务结束)。
- 仅在当前单份会话等待回答且没有运行中任务时，最后一条问题选项可操作。提交回答要明确继续批改。历史选项只读。[批次拥有的会话](domain-and-storage.md#领域对象)从批量页面处理。独立会话 Enter 换行，Ctrl/Cmd+Enter 发送，输入法选词期间不发送。
- 单份和批次共用[复核组件](../web/src/components/grading/)，按冻结版本显示项目名称。证据定位使用锁定正文，原件用于对照。教师修改后的理由与草稿分析分开显示。历史 `CONVERSION_WARNING` 可能含其他注意事项，应展示具体说明。
- 用户操作与浏览器截图见[教师说明](../docs/使用说明书.md)，实机复测见[前端状态同步验收](../docs/acceptance/windows-release-frontend-state-sync.md)。

## 前端样式约定

- [基础样式入口](../web/src/styles.css)和[界面调整入口](../web/src/styles/ux-polish.css)只保留 `@import`。两者按历史层叠顺序加载 [legacy](../web/src/styles/legacy/) 的分区样式。同一功能可能有基础与覆盖规则，调整时先核对导入顺序。
- 新页面和独立组件使用 `web/src/styles/<module>.css` 或 `*.module.css`。颜色、圆角和动效优先复用 [tokens.css](../web/src/styles/tokens.css) 的语义变量，避免硬编码。
- 修改既有模块时定位原定义，或将整个模块迁到独立文件。禁止新增 `!important` 或在末尾重复选择器覆盖旧样式。
- 按业务域分批迁出，核对并清理无引用的 class。评分表工作区与预览、侧栏长文本裁剪及跨页面工具活动条已迁至[评分表样式](../web/src/styles/rubric.css)、[评分表预览样式](../web/src/styles/rubric-preview.css)、[侧栏标签样式](../web/src/styles/sidebar-labels.css)和[工具活动样式](../web/src/styles/tool-activity.css)（零 `!important`）。每次拆分同步完成构建和对应页面的视觉验收。

`npm run architecture:check` 用 [PostCSS](../scripts/checks/architecture.ts)逐文件核对历史规则数、声明数及 `!important` 上限，确保每个历史分区恰好被引用一次，其他样式表禁止 `!important`。拆出模块后同步下调上限，评审时仍需核对选择器重复和覆盖顺序。

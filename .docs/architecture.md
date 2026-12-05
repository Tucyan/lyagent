# 系统架构

## 当前系统

本地教师工作台由 Fastify 提供 API、React SPA 和流式交互，覆盖课程资料发布与回滚、课程答疑、评分表设计、单份和批量批改、教师复核与成绩导出。Windows 发布启动器负责本地纯 Node 教师应用（内置进程内 `mupdf` WASM + `fflate` 文档解析引擎，不捆绑 Python 或外部文档转换旁路服务）。独立学生端有自己的 Fastify 入口、React SPA、账号权限和额度，复用课程知识读取与答疑能力。用户验收进度见[里程碑](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md)。

## 组件与调用路径

```text
教师浏览器 → 本地 Fastify → Service → Workspace / grading.sqlite
学生浏览器 → 学生 Fastify → 账号、额度、课程与会话 Service → 学生端 Workspace
需要模型的请求 → 受控 Agent → 工具适配层 → 领域 Service 和外部 Provider 接口
```

- Fastify 路由解析输入并绑定课程、作业和会话上下文。创建、发布、确认等确定性操作直接调用 Service。各条 Web 路由根据业务注入 Agent 工厂。
- Agent 执行模型循环，工具白名单限定可访问能力。Service 实现发布、检索、计分、状态转换、审计和恢复。
- `src/core/` 提供 Message Bus、Agent Router、Agent Runtime、Tool Registry 和文件安全基础设施。现有 Web 请求由 Fastify 直接接入业务路由。
- [领域与存储](domain-and-storage.md)记录文件与 SQLite 的分工。模型、网页搜索和文档转换通过可注入接口访问（生产默认使用进程内 `LocalDocumentConversionClient`）。

资料规划、课程答疑、评分表推荐与设计、作业命名与批改的 Pi 调用受 `AgentExecutionBudget` 控制，每次业务任务默认最多 64 个模型轮次、128 次工具调用和 10 分钟。评分表的续问与备用 Agent 共用该任务预算。超限、超时或显式取消会中止模型。Pi 已开始工具调用时，预算保留任务所有权直至此次 Agent 调用完成，避免任务释放后发生迟到写入。已进入文件提交的操作可能完成。预算记录计数和截止时间。

## 四类Agent

| Agent | 负责 | 不负责 |
|---|---|---|
|资料导入|理解资料、规划结构、生成staging内容|直接发布、访问其他课程、任意文件写入|
|课程答疑|搜索并读取active release、组织带引用回答|修改知识库、读取作业或配置|
|评分表设计|识别歧义、生成和修改评分草稿|绕过Schema、直接修改冻结版本|
|作业批改|依据冻结Rubric选择证据并形成评分草稿|选择其他学生、计算最终总分、直接写CSV|

## 不可破坏的架构约束

1. Agent输入不能成为身份或路径授权依据。`courseId`、`importId`、`assignmentId`、`batchId`和`studentId`来自服务端`ToolContext`。
2. Tool不能直接包含复杂业务逻辑；确定性规则放入Service，Tool只负责Schema和调用适配。
3. Service不能反向依赖Agent或Channel。
4. 答疑只通过`active.json`解析当前不可变release，禁止扫描staging。
5. 每个批改job只写自己的JSON和Markdown；批次CSV由单写者聚合。
6. 外部Provider通过接口注入，核心领域逻辑不依赖具体模型或企业微信SDK。
7. 教师端 Agent、作业命名和身份识别使用 `models.primary`，学生端答疑读取独立的环境配置。`qwen-openai`固定使用Chat Completions；`openai`在Base URL为API根地址时使用Responses，在Base URL显式以`/chat/completions`结尾时使用Chat Completions，设置验证与运行时共用同一判定。每次教师端批改与作业命名运行均从主模型开始；只有`read_submission_image`或`render_document_page`成功返回图片内容后，程序才从下一轮起切换至可选`models.vision`并保持到该次运行结束。模型元数据、Provider地址、切换时机和凭据查找由程序控制，Agent不能选择Provider或读取密钥。
8. 模型配置写入在跨进程锁内执行两阶段本地事务：`prepared`日志提供崩溃回滚，配置提交后写`committed`再清理。规范Workspace身份同时界定事务日志、Windows全局Mutex和Workspace隔离的DPAPI凭据命名空间；日志不保存明文密钥，并发进程或不同Workspace不能交错/混用Provider密钥和模型元数据。
9. Windows发布入口由Node监督进程拥有本地教师应用子进程。监督进程按规范Workspace身份获取全局Mutex、以实际环回bind保留端口（3001–3010）、等待应用`/api/health`就绪；退出只回收已记录的子进程树。模型设置以退出码42安全重启应用。

文档解析由进程内 `LocalDocumentConversionClient` 统一承担（详见 [ADR-0004](decisions/0004-in-process-document-engine.md)）：`mupdf` WASM 负责 PDF 逐页文本提取与按页 PNG 渲染，`fflate` XML/关系解析器负责 DOCX 与 PPTX 正文、表格和嵌入图片提取，PNG/JPG/JPEG 图片直接写入受控视觉资产，不依赖外部 Python 或 Docling Serve。

## 关键流程

### Windows发布启动

`start-course-agent.bat`只调用发布包内Node启动器。启动器默认使用`%LOCALAPPDATA%\CourseAgent\workspace`，应用端口依次选择3001–3010，监听地址固定为`127.0.0.1`。文档解析随主应用进程内运行，无需启动外部转换服务。

### 知识发布

```text
导入资料
→写入knowledge/{courseId}/staging/{importId}
→校验链接、图片、manifest和路径
→原子移动到releases/{releaseId}
→原子替换active.json
→新答疑会话读取新版本
```

失败时保持旧`active.json`不变。release发布后不可修改。

已发布资料的修改走独立修订流程：管理页读取release目录树和正文，Service以该快照创建带`baseReleaseId`的新Import/staging；教师只编辑staging，发布前线上答疑仍读取原active release。草稿发布后生成新的不可变release并替换active指针。管理页可只读浏览任意release，但不能向release目录写入。

### 课程答疑

```text
Web /qa
→ POST SSE
→ Course QA Agent（只读工具）
→ KnowledgeService（active release）或 WebEvidenceService（DDGS → 受控网页读取）
→ submit_answer 引用校验
→ active release 核验、本地会话持久化、final SSE
```

流式事件只传递文本增量和安全的工具活动摘要；页面将`final`前的文本以“处理过程（非最终回答）”独立展示且不写入会话，正式回答只取`final.answer`。流式事件排除思维链、Prompt、完整工具参数、绝对路径与密钥。工具活动默认显示最近五项，可展开查看其余安全摘要。课程引用必须是本轮从绑定版本读取的行，网络引用必须来自本会话已搜索并已读取的受控网页结果。提交和原文预览的版本校验见[Web 答疑会话](domain-and-storage.md#web-答疑会话)。

### 评分表设计

```text
Web /rubrics
→ 创建Assignment并保存受控参考资料
→ 选择并持久化加分制、减分制或混合制
→ Rubric Designer Agent（固定工具白名单）
→ RubricService校验并保存可编辑草稿
→ 教师人工编辑、校验并确认冻结
→ 不可变rubric-vN.json
```

评分制度选择、草稿版本、冻结版本和会话历史由程序控制。Agent只能读取当前Assignment的受控上下文和来源，并通过结构化工具提出澄清问题、给出不写入草稿的教师回复或提交草稿；咨询、审阅和解释类请求在没有明确改稿指令时只回复，不改变草稿版本。Agent不能冻结版本、选择其他Assignment或访问任意路径。评分表SSE只展示程序生成的固定处理阶段文案、本地化工具摘要，以及`reply_to_teacher`结构化参数中经过长度限制的最终回复增量；不转发其他Provider原始文本增量。完整Prompt、来源原文、其他工具参数、路径和密钥不进入浏览器或普通日志。会话重进只读取已保存状态，不调用模型；AI只在教师选择制度或发送消息时运行。模型未配置时，程序创建同制度的最小合法草稿，教师仍可从结构化编辑器完成全部流程。

答疑和评分表的流式HTTP连接只负责实时展示，不拥有Agent任务生命周期。页面切换或网络断连后，服务端继续完成当前任务并在成功后持久化；显式停止使用服务端运行ID调用取消接口，中止轮次不写入会话。

评分表后续轮次向模型提供当前会话最近四轮的教师消息和可见回复，用于理解指代和教师的先前选择。处理过程和工具轨迹不进入对话上下文。评分区间以服务端两位小数的规则校验为准，Agent 的口头解释供教师参考。

### 批改发布

评分草稿提交由服务端按会话串行化，并经前后端共享的规则引擎依据冻结评分表（同时兼容 `1.0` 与 `2.0`）校验按档定分、区间打分步长、自动推导归属等级 `selectedLevelId`、固定/按次/区间加扣分以及条件总分封顶 `scoreCaps`。文字证据的短引文必须真实出现在锁定提交的对应行段。运行中进程若重启，原运行标记为`INTERRUPTED`且不会自动再次调用模型；尚未领取的排队运行才会继续。正式结果以JSON为事实来源（并记录 `confirmationMode: "auto" | "manual"`），读取或重复确认会补齐Markdown、确认审计和SQLite终态。仅当单份会话或所属批次开启高置信度自动确认、Agent 提交草稿完成且未处于 `waiting_for_teacher`、同时满足会话或批次配置的整体置信度阈值（默认 `>= 0.85`）、单项最低置信度阈值（默认 `>= 0.7`）、`lowCount === 0`、`review.requiresReview === false` 与 `warnings.length === 0` 时，服务端才自动执行确认，否则仍保留草稿交由教师复核。批次成员使用所属批次的设置，包含从已有会话创建的批次。自动确认在正式 JSON 写入前失败时，保留可人工确认的草稿。正式 JSON 写入后，批次按该成绩结算，后续读取可补齐 Markdown、审计和状态。会话列表只读取确认方式。

```text
领取带租约的job
→模型生成草稿
→程序校验并计算总分/Review规则
→临时文件写入并原子rename
→保存resultHash
→SQLite事务提交终态
→批次结束后重建summary.csv
```

启动恢复先协调正式结果文件和SQLite，已有有效结果时不得再次调用模型。

## 教师工作台

根路由 `/` 是教师/管理员 Dashboard；`/knowledge` 是课程资料库，`/qa` 是课程答疑，`/rubrics` 是评分表设计，`/setup` 与`/settings/models`复用模型设置表单。主模型尚未配置时，浏览器进入首次设置页，除健康检查和模型设置外的核心API返回`SETUP_REQUIRED`。模型配置只在应用首次启动时检查；配置完成后的同源页面链接、侧栏切换和会话链接统一使用 History API 导航，并监听浏览器前进/后退，不重新挂载启动检查。API下载、外部链接以及模型设置保存后的安全重启仍使用浏览器原生导航。Dashboard 只通过 `DashboardService` 组合 `MaterialService`、`KnowledgeService`、`SessionService`、`RubricAssignmentService` 与批改只读统计接口的受控结果，不调用 Agent、模型或网络服务，也不写入遥测数据。

Dashboard 返回课程元数据、active release 元数据、文档/答疑会话计数、评分标准数量、批改与待复核计数、批次数及截断后的最近活动摘要。单个课程的 active release 损坏时，该课程标记为 `unavailable`，不影响其余课程的统计。工作台 `/` 串联资料库、课程答疑、评分标准设计、单份/批量批改与「3. 成绩导出」完整流程。

## M4单份批改边界

- `GradingSessionService`绑定唯一课程、冻结评分表版本、不可变原文件、转换后Markdown版本与程序生成的内部ID；会话显示名与学生报告的作业名称是两个独立字段。
- `SubmissionConversionService`只依赖供应商无关的`DocumentConversionClient`，默认由进程内`LocalDocumentConversionClient`（`mupdf` WASM + `fflate`）转换 DOCX、PDF、PPTX；Markdown、TXT 与受支持的图片（PNG、JPG、JPEG）直接处理（图片原件写入受控 `converted/assets/original.{ext}` 并生成引用该原图的 Markdown）。纯扫描/低文本密度 PDF 生成带页码提示的占位 Markdown 并记录 `lowTextPages`，供视觉模型按页查看；课程资料库导入纯扫描无文本层 PDF 时直接返回明确错误。基础设施故障（如自定义/远程转换器）在自动退避期间进入`waiting_for_converter`，工作器停止后进入`conversion_failed`并保留手动重试能力；明确解析失败和本地结果拒绝不允许直接重试。详细状态规则见[领域与存储](domain-and-storage.md)。重试始终复用不可变原件。
- `PiAssignmentGrader`在正式批改轮次只获得固定14项批改工具（在原13项基础上新增受控`render_document_page`按页渲染 PDF 原件工具）。未手填作业名称时，程序在提交转换完成后强制启动专用命名轮次，该轮次只开放作业文件浏览、正文搜索、正文读取、`read_submission_image`、`render_document_page`和`set_submission_title`；模型必须同时核对正文与原始文件名，冲突时以正文标题为准，纯图片或扫描 PDF 作业可调用`read_submission_image` / `render_document_page`查看图中标题（未配置视觉模型时安全回退至文件名）。冻结评分标准由服务端注入系统提示词；总分、证据、置信度和Review状态由程序在提交草稿时重算。
- `GradingRunService`默认以并发1执行后台轮次，把安全处理摘要、模型回复、`model_switch`和脱敏工具活动写入可按序号回放的事件表；终态等待以100ms间隔查询SQLite，最后一次等待不超过剩余截止时间。视觉Provider失败不会回退主模型，页面断开不会取消运行。
- `GradingResultService`负责乐观版本、教师审计、Review确认和不可变JSON/Markdown发布。Agent不能直接发布正式结果。单份和批次 Review 共用报告 Markdown 渲染，通过受控会话接口加载图片，批注使用原始附件路径匹配证据；同时在作业左侧提供「批注对照 / 原件预览」切换（PDF 安全内嵌预览、DOCX 由 `docx-preview` 前端保真渲染、图片直览）。
- `GradingCsvExportService`支持按学生、精确冻结评分表或批改批次生成可重建CSV与预览行；除批次汇总显式开启`includeUnconfirmed`外，仅读取校验通过的已确认JSON结果；Agent不计算或写入成绩表。`/grading/exports`是独立成绩导出工作视图，预览区提供内嵌列设置（含独立`评分标准`列、`得分率`列与精简得分点表头），按学生跨多份评分标准（`>=2` 份）预览时自动切换为精简汇总预设并支持一键展开全部明细列。预览表格默认全选并支持逐行勾选导出，采用可搜索选择器筛选批次/评分标准，仅从单份批改或批量批改入口跳转进入时才提供对应的快捷返回入口；侧栏折叠按钮保持高于导出粘性表头的层级。

## 依赖方向

允许：

```text
api / student routes → services
api / student routes → agents → tools → services
services → storage / external provider interfaces
```

禁止：

- `services`导入React、Fastify路由或具体Channel；
- `agents`直接导入`node:fs`、数据库或网络客户端；
- 前端读取Workspace绝对路径；
- `db`或文件适配层调用Agent。

出现需要反向依赖的需求时，先通过接口或事件解除耦合；若仍需改变边界，先记录ADR。

## M5 批量批改边界

`/grading/batches` 是独立于 M4 单份会话页的批量操作界面，仅保留跳转至 `/grading/exports` 的「导出成绩」入口（自动选中当前批次并提供快捷返回）。批次只编排已有的单份批改会话：每个学生仍由自己的 M4 会话、转换结果、草稿和 Agent 工具上下文隔离，批量协调器不合并学生正文，也不扩大 Agent 的文件权限。

批次详情从各会话当前草稿或正式结果动态补充分数、整体置信度和 Review 状态，不在 SQLite 重复保存评分事实；M4 保存草稿或正式确认后路由同步调用 `syncSessionResult` 更新 SQLite `review_status` 计数。`/grading/batches` 默认加载当前课程全部标准的批改历史（支持「全部标准 / 当前标准」切换与关键词检索）。`/grading/batches/review?batch=…&session=…` 提供批次内页内复核：左侧会话列表与报告/评分双栏共用同一 SPA，支持状态计数筛选、置信度/总分排序、当前项自动滚入可视区域及浏览器前进后退恢复选择；教师可拖动双栏分界线、版本化修改结构化评分、重新批改或正式确认。重新批改只创建下一次受限尝试，正式确认仍由 `GradingResultService` 校验复核原因并发布不可变结果。

批量文件先进入 SQLite 驱动的上传草稿和受控 `batch-uploads/` staging。每项独立推进身份、转换、命名与就绪状态，进程重启后从持久状态恢复；只有全部保留项就绪时，正式批次、job 预留和草稿 `committed` 状态才在同一 immediate 事务中提交。Markdown 共享附件由程序按实际引用筛选后复制到各自会话，Agent 仍只看到当前会话的受控路径。

`GradingBatchService` 负责 1–120 份成员校验、全局会话预留、1–8 并发调度、暂停/恢复、教师问题、有限重试和租约恢复。队列任务开始时才在 SQLite 事务中领取 job；暂停只阻止新领取，正在运行的 job 会自然结束并释放并发槽。教师回答使批次 job 从 `waiting_for_teacher` 进入 `pending`，重新领取后以继续评分的 grade 轮次执行。租约 owner 与尝试次数共同构成 fencing 条件，过期执行不能发布或终结后来领取的 job；每次尝试写入独立结果路径，旧执行也不能覆盖新尝试文件。`GradingSummaryService` 为每个成功 job 原子写入带尝试版本的 JSON 事实快照及 Markdown 预览，并以串行写者从当前尝试快照重建班级 CSV。API 和页面只发出确定性命令、读取状态，不自行计算分数。

启动恢复按“有效结果快照、已持久化草稿、前一进程租约”顺序协调状态；已有有效结果时禁止再次调用模型，缺失的 Markdown 会从有效 JSON 补建。教师在 M4 修改或确认后，启动恢复和 CSV 导出都会刷新对应快照、job 状态与汇总。批次完成表示本轮没有可自动继续的 job，不等同于教师确认正式成绩。

## 独立学生端服务

学生端以独立进程 `src/student-main.ts` 与独立前端产物 `dist/web-student/` 运行，可在具备 Node.js 和原生 SQLite 依赖的独立环境运行。学生端只挂载自身的账号、课程、答疑和同步接口。

- **功能范围**：学生端仅提供课程选择、课程资料阅读（含受控搜索与图片资源读取）与课程答疑，并按 `userId + courseId` 隔离保存学生个人的答疑会话历史。
- **资料共用**：支持同机共享 `workspace/knowledge/`，或由本地教师工作台在资料库页面将已验证的不可变 `active release` 打包并通过 `POST /api/sync/courses/:courseId/releases`（Bearer Sync Token + 整包及逐文件 SHA-256 校验）一键同步至学生端服务器。
- **账号与额度**：`student-portal.sqlite` 独立管理教师管理员账号、学生账号、课程访问许可、课程邀请码与答疑额度账本；答疑调用前在 SQLite `IMMEDIATE` 事务中原子预占额度，模型失败、超限或客户端取消时自动退还，成功时记录 Token 消耗。

# 领域与存储

## 领域对象

| 对象 | 含义 | 唯一身份 |
|---|---|---|
|Course|一门课程及其知识库|`courseId`|
|Import|一次资料导入尝试|`courseId + importId`|
|Knowledge Release|通过发布校验并存入历史的不可变知识版本|`courseId + releaseId`|
|Assignment|作业要求和评分表集合|`assignmentId`|
|Rubric Version|冻结后不可修改的评分标准|`assignmentId + rubricVersion`|
|Grading Batch|使用固定作业、Rubric、Prompt和配置的一批任务|`batchId`|
|Grading Job|批次中某名学生的一次正式批改|`batchId + studentId`|
|Review Event|教师对结果的确认或修改记录|`eventId`|

这些标识符由程序创建和校验，不从模型文本推断，也不能直接拼接未经校验的文件路径。

## 教师 Workspace

```text
workspace/
├─ config/                         # app.json，发布启动器另写 runtime.json
├─ inbox/materials/{importId}/       # 导入元数据与受控原件
├─ knowledge/{courseId}/            # course.json、active.json、staging/、releases/
├─ assignments/{assignmentId}/       # 作业元数据、资料、评分表、提交和评分结果
├─ sessions/web/{courseId}/          # 教师答疑会话
├─ batch-uploads/{uploadId}/         # 批量上传草稿文件
├─ batch-grading/{batchId}/          # 批次尝试快照与处理汇总
└─ grading.sqlite                   # 单份与批次控制状态
```

开发和发布模式的 Workspace 根目录及覆盖方式见[本地开发](development.md)。具体批改文件布局见[单份批改存储](#m4单份批改存储)。

课程重命名和归档按课程串行更新元数据。永久删除前，教师端会检查工作台正在处理的请求和该课程的批改、解析任务，并在清理期间拒绝可能写入教师 Workspace 的请求。批次快照、汇总 CSV 和上传目录清理完成后才移除对应 SQLite 记录。会话清理失败时保留删除标记，重试时继续处理。独立部署的学生端副本由学生端管理。

## 学生端 Workspace

学生答疑以 `userId + courseId` 隔离，历史以 JSON 存在 `student-sessions/{userId}/{courseId}/{sessionId}.json`。`state/student-portal.sqlite` 保存账号、登录会话、课程访问许可、邀请码、同步令牌记录、额度策略和用量账本。学生端按课程从 `knowledge/` 读取当前 active release。两个入口从同一仓库使用默认 Workspace 时，学生端直接读取教师端发布的 `knowledge/`。学生端使用独立 Workspace 时，由教师端主动推送已发布知识版本。并行开发的独立目录设置见[本地开发](development.md#独立学生端)。

## 事实来源

| 数据 | 事实来源 | 派生数据 |
|---|---|---|
|当前课程知识版本|`active.json`及其指向的release|目录缓存、搜索结果|
|评分标准|冻结的`rubric-vN.json`|界面展示和Prompt片段|
|单份正式批改|`{studentKey}.json`|学生 Markdown、CSV 列|
|教师修改历史|追加写审计JSONL|当前Review状态|
|批处理控制状态|SQLite job记录|批次计数和进度条|
|班级汇总|正式结果JSON集合|`summary.csv`|

`summary.csv`、搜索索引和计数缓存必须可以重建，不得成为唯一数据来源。

## M5 批次状态与结果

SQLite 表 `grading_batches` 保存批次绑定的唯一 Assignment、冻结 Rubric 版本、并发上限、高置信度自动确认开关与阈值（`auto_confirm_high_confidence`、`auto_confirm_overall_threshold`、`auto_confirm_minimum_threshold`，批次成员运行时使用此设置）和运行状态；`grading_batch_jobs` 保存与 M4 会话的一对一成员关系、学生标识、尝试次数、下一轮会话信息、租约拥有者和租约到期时间。一个 M4 会话全局只能属于一个批次，同一批次内学生编号唯一；被批次预留的会话不能从 M4 直接启动 grade/chat 或删除，以免两个运行争用同一草稿或破坏成员文件。批次预留、M4 状态 CAS、run 创建与删除 claim 均使用 SQLite immediate 事务，并在事务内同时检查会话状态、删除标记、活动 run 与 reservation。批次允许 `draft`、`running`、`paused`、`completed`，job 允许 `pending`、`running`、`waiting_for_teacher`、`needs_review`、`completed`、`failed`、`cancelled`。

`grading_batch_uploads` 与 `grading_batch_upload_items` 保存正式批次创建前的可恢复上传状态（包括 `auto_confirm_high_confidence` 开关与 `auto_confirm_overall_threshold`/`auto_confirm_minimum_threshold` 阈值，并在处理单项报告和提交批次时透传到成员会话与正式批次）。草稿项允许 `pending`、`identity_required`、`converting`、`naming`、`ready`、`failed`、`committed`；报告与筛选后的附件位于受控 staging。同一 item 的文件替换、处理、身份修改、重试和移除使用项级串行锁，避免旧转换/命名轮次把新文件状态写成 `ready`；不同 item 仍可并行处理。正式提交和取消会按 item ID 稳定顺序取得该上传草稿全部现有 item 锁，并在锁内重新读取草稿与 item 状态；因此提交等待正在进行的替换/处理，替换也不能在批次创建 await 窗口改写已提交 session 快照。批次仅从锁内复读的全部 `ready` 项创建；创建失败保持草稿可重试，成功后 item 状态与批次 session 集合一致。替换先验证报告、附件引用并将完整新文件集写入临时目录；`grading_batch_upload_replacements` 以版本迁移记录 prepare/cleanup 意图，文件切换与 item 变为 `pending`、清空旧 `session_id` 同事务提交，之后才删除旧会话。清理 journal 的 ID 必须是 UUID、路径必须落在受控 Workspace 并通过 `SafeFilesystem`；旧会话删除或备份目录清理失败时保留清理记录供启动恢复重试，不回滚到可能已 tombstone 或部分删除的旧会话；准备阶段中断则恢复原文件。无效替换不会覆盖原 `ready` 项。移除或取消草稿默认保留已创建会话；正式提交在创建 `grading_batches/grading_batch_jobs` 的同一事务内写入 `committed_batch_id`，因此重复请求只能得到同一正式批次。

批量结果的受控目录为：

```text
workspace/batch-grading/{batchId}/
├── results/{jobId}-attempt-{attempt}.json
├── results/{jobId}-attempt-{attempt}.md
└── summary.csv
```

每个 JSON 快照包含其内容 SHA-256 和生成它的 job 尝试次数；读取、恢复与汇总时必须同时校验哈希及当前尝试。Markdown 与带 UTF-8 BOM 的 `summary.csv` 均为 JSON 快照的可重建派生物。CSV 字段执行 RFC 风格引用和公式注入转义，总置信度读取正式结果的 `confidence.overall`。批次快照用于批量复核与汇总，不替代 M4 教师确认后的正式评分 JSON；导出前会读取 M4 最新草稿或确认结果并刷新快照。

批次处理汇总 CSV 包含待复核及已确认的结果。单独的批次已确认成绩 CSV 只从本批次成员当前通过校验的正式结果 JSON 生成，不覆盖 `summary.csv`。

批次列表批量确认时，每条请求携带教师选中时的草稿版本。版本变化、已经确认或需要个别复核的项目单独跳过。重复确认已入库的项目时仍会协调批次汇总。

运行实例通过有期限租约拥有 job，并可续租；租约 owner 与尝试次数是发布快照、失败和终态提交的 fencing 条件。进程重启时，已存在有效快照或可用草稿的 job 直接协调为待复核，不再调用模型；前一进程拥有的运行租约立即回到等待队列。单个 job 最多尝试三次，等待教师回答和失败状态都不占用并发槽。暂停时若最后一组已领取 job 全部结束且没有 pending，批次仍会进入 `completed`，不会形成无法恢复的 paused 状态。

待复核或失败 job 在未达到最大尝试次数时可以重试。重试将 job 重新排队并递增后续尝试号，既有按尝试编号保存的有效快照不被覆盖；新草稿适用相同的确认规则。批次表格和 Review 工作台显示的分数、整体置信度、草稿版本、复核原因与确认方式（`confirmationMode`：`auto` 为高置信度自动确认，`manual` 为人工确认）均在读取时来自当前 M4 草稿或正式结果；未携带该字段的历史正式结果按 `manual` 展示。批次列表保留 Review 导航；只有结果明确标记 `requiresReview: false` 时列表才可直接确认。需要复核的成绩必须进入 Review 页面查看原因、填写备注并逐项确认原因后才能正式确认。教师修改调用乐观版本草稿接口并追加审计记录；人工确认或满足高置信度自动确认规则的自动确认均由 `GradingResultService` 生成不可变正式成绩（并在审计中区分 `teacher` 与 `system/auto-high-confidence`），再把 job 同步为 `completed`。

## Web 答疑会话

同一`SessionService`实例按`courseId + sessionId`串行化完成轮次追加、重命名和删除的读改写；失败操作释放锁，不同会话互不阻塞。删除后排队写入会重新读取并发现会话不存在，不能用旧快照重建文件。该锁是进程内协调，不用于多个独立服务进程共享写入同一Workspace。

每个会话保存`courseId`、创建时的`releaseId`、时间、可选的会话标题与最近 20 条用户/助手消息。新会话绑定创建时的 active release。教师端与学生端在启动模型前检查绑定版本，版本已变更时返回 `SESSION_RELEASE_CHANGED`，学生端此时尚未预占额度。结构化答案和引用通过验证后，程序在进入持久化提交前再次确认版本仍然生效。运行中发现版本变化时结束当前轮次，学生端退还额度。提交前核验通过后发生的发布会使该轮成为历史记录，答案继续绑定其取证版本。被用户停止的流式草稿不保存。进入持久化提交边界后，取消接口返回不可取消。

会话按课程隔离，学生端另按用户隔离。原会话保留历史消息和引用记录。答疑页预览时提交会话 ID，由服务端核对该会话保存的引用路径和行号，且只在绑定版本仍是 active release 时返回原文。学生端的新助手消息另存程序生成的 `citationSourceId`，用于定位原引用所属的消息。缺少这个凭据的学生旧引用可能曾取证于其他版本，预览返回 `409 CITATION_RELEASE_UNVERIFIED`。已验证引用的版本已切换时返回 `409 CITATION_RELEASE_CHANGED`。课程引用包含逻辑路径和行号。网络引用包含本会话`sourceId`、标题、URL和已读行号，完整网页正文不持久化。读取旧会话时，缺少`type`的历史引用按课程引用兼容处理。

已配置模型时，教师端与学生端在首轮完成问答后为尚未命名的会话尝试自动生成简短标题。标题生成在 `final` 发出后执行，通过受同一会话锁保护的 `renameIfUntitled` 写入。生成失败时回退到首条问题的截断摘要，后续轮次不重试。学生端自动重命名产生的 Token 消耗计入该次已完成问答的账本。标题只能由当前课程会话的重命名接口或同会话的自动重命名逻辑写入。删除只删除该会话文件，前端须先获得二次确认。

## 知识版本规则

- Agent只能写当前Import的staging目录。
- 课程可同时存在多个`ready`状态草稿；管理页按课程列出草稿并在刷新后恢复最近更新的一份。
- 从release发起修改时，Service读取该release的受控目录并创建新的Import/staging；新Import通过`baseReleaseId`记录来源，原release与active指针保持不变。
- 草稿正文保存必须携带`expectedVersion`；成功保存后递增草稿版本，并以路径、来源章节和正文SHA-256共同重建manifest哈希。
- 教师端进程内按 Workspace 和导入 ID 串行化草稿生成、正文保存、目录编辑、文件追加、删除和发布的状态校验与写入。`ready`态草稿重新整理目录（`rerun`）会校验可选 `expectedVersion`，基于当前 `staging/` 已保存的正文与文件集合重新切片（保留首个 `#` 标题前的导语且不误切围栏代码块内的 `#` 注释），在生成计划后重新校验版本和状态，期间若有更新则返回冲突，提交时同步更新章节索引；不会覆盖已保存正文或复活已删除文件。不同导入的草稿修改可以并行。
- 草稿重命名、移动或重新整理目录必须保留当前staging正文，不能从原始导入章节覆盖教师已经保存的修改。
- 教师端发布先以当前草稿正文构建候选目录，校验文件、链接、目录树和 manifest，再将候选 release ID 与草稿版本、manifest 哈希一起写入导入记录。候选目录完整验证后才原子移入 `releases/`。替换 `active.json` 前失败会保留旧 active 和可编辑草稿。同一版本和 manifest 哈希重试时复用已记录的 release ID。
- 教师端同一课程的发布与回滚在进程内串行替换 `active.json`。指针替换成功后保存发布状态与 release ID，随后清理草稿。状态写入中断时，下次教师端发布、回滚或该草稿的修改会根据仍指向该 release 的活动指针补齐发布状态。重复提交已发布版本返回同一 release，保留此时的活动指针。
- release不可变；修改课程资料产生新release。
- 历史列表按发布时间倒序呈现有完整可读索引的目录，包括已验证并移入 `releases/`、等待替换活动指针的版本。缺索引或格式损坏的目录跳过。实际使用某个版本时继续按下述完整性规则校验。
- `active.json`只保存活动release及manifest哈希；读取时必须与release元数据的manifest哈希匹配。
- 学生端在同步暂存目录中验证候选 release 的元数据、树、manifest 和全部索引正文。进程内同一 Workspace、同一课程的同步串行提交，最后原子替换 `active.json`。重复同步还会重验已存 release 的元数据、树和全部正文；同一 release ID 的不同版本会返回冲突。校验失败清理当次暂存，指针写入失败时保留已验证的发布目录供重试，两种失败均保留旧 active 指针。旧格式 release 同步时按原始 draft 和重新计算的全文哈希校验。
- 新release的 `manifest.json` 索引完整内容由release哈希绑定，并保存逐文件正文SHA-256；读取active release时验证active指针、release元数据、索引和完整树，不扫描所有正文。QA搜索或读取每篇正文前按索引校验该文件哈希，`MaterialService.readReleaseContent`也只在目标正文校验通过后返回内容。旧格式release没有逐文件索引时，持久`MaterialService`实例首次读取会全量扫描正文并缓存通过release/manifest哈希校验的逐文件预期哈希；之后每次仍验证active指针、release元数据和由原始draft保护的树，且在实际使用目标正文前重新校验该文件哈希。缓存不改写旧release；缺少原始draft或树不一致时拒绝读取。回滚前验证目标release，历史release目录保持不变。

## Rubric规则

冻结时按去重后的 warning code 集合确认；同一code在多个criterion产生警告只需确认一次，缺少或多余code仍拒绝冻结。

- 新建评分表 Assignment 必须绑定教师明确选择的课程；评分表页面读取课程列表，并允许在没有课程时直接创建后选中。为兼容旧客户端，请求省略`courseId`时仅在 Workspace 恰好存在一门课程的情况下自动绑定，多课程或无课程时拒绝推断。
- Assignment的作业要求与参考资料至少存在一项；仅有参考资料时允许要求为空。
- `design-session.json`保存已选评分制度和最近40条用户/助手消息。助手消息只保存完成轮次的最终文案、程序生成的固定处理阶段摘要、工具活动摘要和可选问题选项；Provider原始文本、失败或中止轮次不保存。
- 咨询、审阅或解释类轮次保存教师问题和Agent最终回复，但不写入评分表草稿，也不递增草稿版本；只有明确的创建或修改请求才允许产生新草稿。
- 已选评分制度在存在草稿或冻结版本后不可改变；重进会话只恢复本地状态，不触发模型调用。
- 草稿写入使用`expectedVersion`乐观并发；冻结后删除可编辑草稿并写入带哈希的不可变`rubric-vN.json`。
- 从冻结版本创建修订会复制为新的草稿并记录`baseRubricVersion`，不会覆盖历史版本。
- 删除评分会话必须先由前端二次确认。存在引用该 Assignment 的批改会话（含待清理记录）、批次或批次上传草稿时，删除返回 `409 RUBRIC_IN_USE`。教师端在删除期间拒绝新建批改会话、批改会话修订和批次上传草稿。这些请求正在处理时，删除也返回冲突。创建批次上传草稿前会验证所选冻结版本存在。
- 无批改引用时，服务端永久删除整个受控 Assignment 目录，其中含参考资料、`design-session.json` 聊天记录、当前草稿和全部冻结版本。永久删除课程时先清理批改数据，再清理课程内的 Assignment。
- 冻结的JSON是评分规则事实来源；Markdown是包含评分等级、证据要求、加/扣分、总分封顶与重叠组语义的可读导出。嵌套规则不使用CSV作为事实来源。
- `schemaVersion: "2.0"` 是新草稿与修订草稿的规范格式；已冻结的 `1.0` 版本保持不可变、只读兼容加载，不原地改写。基于 `1.0` 冻结版本创建修订时自动无损升级为 `2.0` 草稿。
- `2.0` 主体评分项移除全局 `partialCreditAllowed`，采用 `levels`（按档定分，含 0/满分二档）或 `scored`（区间/连续打分，步长 `step: 1 | 0.5 | 0.1 | 0.01`，默认 `0.5`，参考分档不重叠即可并按 `step` 判定衔接）。
- `2.0` 扣分规则与奖励规则统一使用单一 `policy`：`fixed`（固定一次 `amount`）、`per-occurrence`（按次累计 `unitAmount` 至 `maxAmount`）或 `range`（按 `step` 在 `[minAmount, maxAmount]` 内酌情取值）。历史 `1.0` 规则继续通过共享规则引擎 [rubric-engine.ts](../src/schemas/rubric-engine.ts) 兼容执行。
- `2.0` 支持可选一等规则 `scoreCaps`（条件总分封顶）；Agent 仅判断是否触发，程序在计算最终总分时执行封顶。
- 批改Agent默认在冻结规则允许时按证据和严重程度使用区间内具体分值，不把区间规则简化成`0/上限`二选一；满分只用于有充分证据证明完整达到最高标准的项目。固定一次与按次规则仍必须严格使用冻结金额或增量。
- 区间/连续得分的 `selectedLevelId` 由程序在校验草稿时按 `score` 自动推导并同步；按档定分项严格校验分值与冻结档位一致。
- 减分制显式记录每条规则是否触发、实际扣分（及可选次数 `occurrences`）、证据和置信度。
- 新批改草稿的默认证据是结构化评分分析论据，包括作业表现观察、冻结标准对应关系和具体分值理由；它是面向教师的简明可审计结论，不是模型隐藏思维链。原文行号、短引文和图片只作为可选佐证；历史结果继续兼容原有文本与图片证据。
- 同一 `overlapGroup` 的互斥校验由共享规则引擎处理。
- 总分、重复扣分、总分封顶和置信度聚合由程序计算。

评分表精确Schema以`src/schemas/rubric.ts`（`2.0`）、`src/schemas/rubric-v1.ts`（`1.0` 只读兼容）与`src/schemas/rubric-engine.ts`（共享规则引擎）为事实来源；批改Schema以`src/schemas/grading.ts`为事实来源。本文件只维护不变量。

## M4单份批改存储

一个批改会话绑定唯一课程、一个评分表Assignment的冻结版本、一名学生、一份不可变原文件和一个当前Markdown提交版本。`batchId`、`studentKey`与会话ID均由程序生成，姓名和学号不参与路径拼接。

`GradingSession.title`是教师可重命名的会话显示名；`submissionTitle`是每名学生当前报告的作业名称，不等同于共享的`Assignment.title`。创建会话时可手填`submissionTitle`；留空时状态为`pending`，命名Agent运行前以CAS进入`resolving`，成功调用`set_submission_title`后变为`resolved`，失败则记录`failed`并允许重试。迁移前会话按`pending`兼容；服务重启时遗留的`resolving`恢复为`failed`，不根据旧会话名静默推断作业名称。

```text
assignments/{assignmentId}/
├─ submissions/{batchId}/{studentKey}/
│  ├─ metadata.json
│  ├─ original/submission.{ext}
│  └─ converted/submission-vN.md + assets/*
└─ results/{batchId}/
   ├─ {studentKey}.draft.json
   ├─ {studentKey}.json
   ├─ {studentKey}.md
   ├─ sessions/{studentKey}.json
   └─ audit/{studentKey}.jsonl
```

`grading.sqlite`中的`grading_sessions`、`grading_jobs`、`agent_runs`和`agent_run_events`只保存控制状态与可恢复事件。学生正文、草稿正文、正式结果和审计正文保存在受控Workspace文件中。正式JSON是事实来源，Markdown可重建。

提交转换状态由程序维护：`queued → running → ready`是成功路径；Markdown、TXT 与受支持的图片（`.png`/`.jpg`/`.jpeg`）在创建会话时直接进入`ready`，其中图片作业同时保存不可变原件与受控视觉资产`converted/assets/original.{ext}`，并生成引用该原图的`converted/submission-v1.md`。DOCX、PDF 与 PPTX 默认经进程内轻量引擎（`LocalDocumentConversionClient`）提取规范化 Markdown、嵌入图片资产与可选结构元信息 `documentMeta`（记录 `format` 及 PDF 的 `pageCount`、`perPageChars`、`lowTextPages` 并保存在 `metadata.json`）。暂时性基础设施错误在自动重试期间进入`waiting_for_converter`，工作器停止（包括自动重试耗尽或处理超时）后进入`conversion_failed`，保留原安全错误码和`retryable: true`，清除下一次自动重试时间。该失败终态不再自动恢复，可由教师删除或手动重试；手动重试重置尝试次数并复用不可变原件。启动恢复将旧的耗尽waiting会话转为同一终态。明确文件解析失败、不可变原件缺失也进入`conversion_failed`，但`retryable: false`；转换结果未通过本地安全或格式校验进入`result_rejected`，必须重新上传。提交、状态轮询和结果下载发生暂时性网络错误时，均按5秒、30秒、2分钟的默认退避序列在配置的次数上限内自动重试。任务在状态完成后、下载结果前丢失时从不可变原件受限重提，不得误记为安全拒绝。评分和作业命名只允许读取`ready`提交；对 PDF 提交，服务端提供受控 `renderSubmissionPdfPage` 能力按页渲染不可变原件供视觉模型查看。

`grading_sessions`同时保存转换尝试次数以及可选的安全错误代码、教师可读固定消息、可重试标记、最后失败时间和下次重试时间。不得保存转换供应商的原始异常、学生正文或外部响应；重试和成功完成会清除旧错误字段。迁移前的通用`failed`记录根据是否已有外部任务ID迁移为等待服务或终态失败，并使用明确的历史兼容错误码。

已开始批改的提交与已确认结果不原地覆盖；教师选择“创建副本以编辑”或“创建副本重批”时，系统从当前锁定Markdown及其受控图片资源创建新的单份批改会话，原会话及正式JSON保持只读。`submissionHash`始终包含原件、当前Markdown和资源路径/内容哈希。相同会话同一时刻只允许一个排队或运行中的Agent run，grade与chat运行都会持久化`activeRunId`供页面恢复。

批改失败、显式取消或服务重启中断后，原锁定提交可在同一会话重新排队；已有草稿的修订轮次仍可再次进入`waiting_for_teacher`。重启恢复会清理中断run的活动索引，尚未执行的queued run保留活动索引并继续单线程执行。

会话列表可按`assignmentId + rubricVersion`精确筛选。重命名只修改会话显示名；删除会话会级联删除该会话的转换任务和Agent事件，并移除由程序ID定位的提交与结果目录，不删除共享Assignment或冻结评分表。转换、作业命名或批改仍活动时不得删除；转换已失败或结果已拒绝时，尚未开始的pending命名不阻止删除。提交版本文件写入、手动转换重试与删除共用会话级互斥锁，删除取得锁后以数据库CAS写入`deletion_pending`墓碑阻止其他任务准入，再清理由程序ID定位的目录，全部清理成功后删除数据库行。清理失败保留墓碑和目录定位信息，允许再次执行删除；对已彻底删除的会话重复删除按成功处理，便于上层持久化协调记录在跨服务崩溃后完成收尾，不得留下无法通过服务恢复的孤立敏感目录。

正式成绩首次确认校验当前草稿的`expectedVersion`；重复确认也必须匹配正式结果的版本。同版本重试可补齐Markdown、审计与SQLite终态，版本不匹配返回冲突，不触发恢复写入。

读取已确认结果时必须校验结构和 `resultHash`；损坏或改写的 JSON 不得被恢复流程、Markdown 重建或 CSV 导出当作正式成绩。CSV导出支持三种范围：学生范围使用同一课程与学号聚合其全部已确认作业（涉及多份评分标准时前端自动使用跨标准汇总预设，仅含评分标准、总分、满分与得分率并支持按需展开逐项明细）；评分标准范围使用精确的`assignmentId + rubricVersion`聚合全部已确认学生结果；批次范围按指定`batchId`聚合，默认仅读取校验通过的已确认结果JSON，仅当显式开启`includeUnconfirmed`处理汇总时才会补充读取待复核草稿。列选择可包含姓名、学号、作业名称、评分标准、逐项得分/扣分/加分（默认仅保留条目名，跨多标准重名时附加标准区分）、逐项置信度、总分、满分、得分率、总置信度、复核状态、教师复核备注和AI评语摘要。CSV不是事实来源。

## 批次 Job 状态机

```text
pending → running
running → waiting_for_teacher | completed | needs_review | failed | pending
waiting_for_teacher → pending
needs_review → completed | pending
failed → pending
```

- 已领取 job 的写入受租约拥有者和尝试号约束。过期或属于前一进程的运行租约可重新排队。已有有效快照或草稿时优先协调结果。
- 暂停批次停止领取新 job，已领取任务继续执行。教师回答、待复核重试和失败重试允许 job 回到 `pending`，共用三次尝试上限。
- `cancelled` 是存储状态之一。单份显式停止与批次暂停分别由对应服务处理。

## 文件与 SQLite 协调

单份确认先原子发布正式 JSON，再补齐 Markdown、审计和 SQLite 状态。读到同版本有效 JSON 时可以协调后续步骤。批次恢复依据可验证的尝试快照、有效草稿和运行租约处理。批次计数与 CSV 由当前状态和结果重算，更新草稿或确认后调用 `syncSessionResult` 同步批次。数据库 Schema 变化须使用版本化迁移并覆盖恢复测试。

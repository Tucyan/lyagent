# 领域与存储

## 领域对象

| 对象 | 含义 | 唯一身份 |
|---|---|---|
|Course|一门课程及其知识库|`courseId`|
|Import|一次资料导入尝试|`courseId + importId`|
|Knowledge Release|一次成功发布的不可变知识版本|`courseId + releaseId`|
|Assignment|作业要求和评分标准集合|`assignmentId`|
|Rubric Version|冻结后不可修改的评分标准|`assignmentId + rubricVersion`|
|Grading Batch|使用固定作业、Rubric、Prompt和配置的一批任务|`batchId`|
|Grading Job|批次中某名学生的一次正式批改|`batchId + studentId`|
|Review Event|教师对结果的确认或修改记录|`eventId`|

这些标识符由程序创建和校验，不从模型文本推断，也不能直接拼接未经校验的文件路径。

## 课程生命周期

课程重命名保留 ID 和关联记录。`course.json` 中可选的 `archivedAt` 标记归档时间。教师工作台默认课程列表隐藏归档课程，总览保留恢复入口，归档与恢复均保留资料、对话和批改数据。永久删除要求教师核对受影响计数并二次确认，后端在任务仍活动时返回 `409 COURSE_DELETE_BLOCKED`。删除清理受控课程知识库、导入记录、教师答疑会话、课程评分标准及关联批改数据与 SQLite 控制记录。持久化的删除标记在操作中断时保留并阻止新写入，教师可在总览重试清理。

批量上传草稿创建时保存所属课程 ID，课程永久删除可清理此前已删除评分标准的上传草稿。历史草稿从现存评分标准或同一标准下能唯一确定课程的批改记录补齐归属。 无法确定归属的旧草稿仍可取消，其文件清理会与课程永久删除互斥。

## Workspace目标结构

```text
workspace/
├─config/
├─inbox/
│  ├─materials/{importId}/
│  └─submissions/
├─knowledge/{courseId}/
│  ├─course.json
│  ├─active.json
│  ├─staging/{importId}/
│  └─releases/{releaseId}/
├─assignments/{assignmentId}/
│  ├─assignment.json
│  ├─design-session.json
│  ├─sources/{sourceId}.txt
│  ├─rubrics/
│  │  ├─draft.json
│  │  └─rubric-vN.json
│  ├─submissions/{batchId}/{studentId}/
│  └─results/{batchId}/
│     ├─{studentId}.json
│     ├─{studentId}.md
│     ├─audit/{studentId}.jsonl
│     └─summary.csv
├─sessions/
│  └─web/{courseId}/{sessionId}.json
├─state/app.db
└─logs/
```

M1已由资料导入服务安全创建`inbox/materials`和`knowledge/{courseId}`下的课程、staging、release目录。新增目录必须由启动或Service安全创建，不能依赖开发者手工准备。

## 事实来源

| 数据 | 事实来源 | 派生数据 |
|---|---|---|
|当前课程知识版本|`active.json`及其指向的release|目录缓存、搜索结果|
|评分标准|冻结的`rubric-vN.json`|界面展示和Prompt片段|
|单份正式批改|`{studentId}.json`|学生Markdown、CSV列|
|教师修改历史|追加写审计JSONL|当前Review状态|
|批处理控制状态|SQLite job记录|批次计数和进度条|
|班级汇总|正式结果JSON集合|`summary.csv`|

`summary.csv`、搜索索引和计数缓存必须可以重建，不得成为唯一数据来源。

## M5 批次状态与结果

SQLite 表 `grading_batches` 保存批次绑定的唯一 Assignment、冻结 Rubric 版本、并发上限、高置信度自动确认开关（`auto_confirm_high_confidence`，批次成员运行时使用此设置）和运行状态；`grading_batch_jobs` 保存与 M4 会话的一对一成员关系、学生标识、尝试次数、下一轮会话信息、租约拥有者和租约到期时间。一个 M4 会话全局只能属于一个批次，同一批次内学生编号唯一；被批次预留的会话不能从 M4 直接启动 grade/chat 或删除，以免两个运行争用同一草稿或破坏成员文件。批次预留、M4 状态 CAS、run 创建与删除 claim 均使用 SQLite immediate 事务，并在事务内同时检查会话状态、删除标记、活动 run 与 reservation。批次允许 `draft`、`running`、`paused`、`completed`，job 允许 `pending`、`running`、`waiting_for_teacher`、`needs_review`、`completed`、`failed`、`cancelled`。

`grading_batch_uploads` 与 `grading_batch_upload_items` 保存正式批次创建前的可恢复上传状态（包括 `auto_confirm_high_confidence` 开关，并在处理单项报告和提交批次时透传到成员会话与正式批次）。草稿项允许 `pending`、`identity_required`、`converting`、`naming`、`ready`、`failed`、`committed`；报告与筛选后的附件位于受控 staging。同一 item 的文件替换、处理、身份修改、重试和移除使用项级串行锁，避免旧转换/命名轮次把新文件状态写成 `ready`；不同 item 仍可并行处理。正式提交和取消会按 item ID 稳定顺序取得该上传草稿全部现有 item 锁，并在锁内重新读取草稿与 item 状态；因此提交等待正在进行的替换/处理，替换也不能在批次创建 await 窗口改写已提交 session 快照。批次仅从锁内复读的全部 `ready` 项创建；创建失败保持草稿可重试，成功后 item 状态与批次 session 集合一致。替换先验证报告、附件引用并将完整新文件集写入临时目录；`grading_batch_upload_replacements` 以版本迁移记录 prepare/cleanup 意图，文件切换与 item 变为 `pending`、清空旧 `session_id` 同事务提交，之后才删除旧会话。清理 journal 的 ID 必须是 UUID、路径必须落在受控 Workspace 并通过 `SafeFilesystem`；旧会话删除或备份目录清理失败时保留清理记录供启动恢复重试，不回滚到可能已 tombstone 或部分删除的旧会话；准备阶段中断则恢复原文件。无效替换不会覆盖原 `ready` 项。移除或取消草稿默认保留已创建会话；正式提交在创建 `grading_batches/grading_batch_jobs` 的同一事务内写入 `committed_batch_id`，因此重复请求只能得到同一正式批次。

上传草稿中的 `ready` 项可更正姓名、学号和作业名称，身份变更同步到尚未开始批改且未被正式批次预留的关联会话，无需重新转换或命名。SQLite v8 记录待补写的身份元数据。元数据补写完成后才允许提交批次或开始批改。

批量结果的受控目录为：

```text
workspace/batch-grading/{batchId}/
├── results/{jobId}-attempt-{attempt}.json
├── results/{jobId}-attempt-{attempt}.md
└── summary.csv
```

每个 JSON 快照包含其内容 SHA-256 和生成它的 job 尝试次数；读取、恢复与汇总时必须同时校验哈希及当前尝试。Markdown 与带 UTF-8 BOM 的 `summary.csv` 均为 JSON 快照的可重建派生物。CSV 字段执行 RFC 风格引用和公式注入转义，总置信度读取正式结果的 `confidence.overall`。批次快照用于批量复核与汇总，不替代 M4 教师确认后的正式评分 JSON；导出前会读取 M4 最新草稿或确认结果并刷新快照。

批次处理汇总 CSV 包含待复核及已确认的结果。单独的批次已确认成绩 CSV 只从本批次成员当前通过校验的正式结果 JSON 生成，不覆盖 `summary.csv`。

运行实例通过有期限租约拥有 job，并可续租；租约 owner 与尝试次数是发布快照、失败和终态提交的 fencing 条件。进程重启时，已存在有效快照或可用草稿的 job 直接协调为待复核，不再调用模型；前一进程拥有的运行租约立即回到等待队列。单个 job 最多尝试三次，等待教师回答和失败状态都不占用并发槽。暂停时若最后一组已领取 job 全部结束且没有 pending，批次仍会进入 `completed`，不会形成无法恢复的 paused 状态。

待复核或失败 job 在未达到最大尝试次数时可以重试。重试将 job 重新排队并递增后续尝试号，既有按尝试编号保存的有效快照不被覆盖；新草稿适用相同的确认规则。批次表格和 Review 工作台显示的分数、整体置信度、草稿版本、复核原因与确认方式（`confirmationMode`：`auto` 为高置信度自动确认，`manual` 为人工确认）均在读取时来自当前 M4 草稿或正式结果；未携带该字段的历史正式结果按 `manual` 展示。批次列表保留 Review 导航；只有结果明确标记 `requiresReview: false` 且复核原因为空时列表才可直接确认。需要复核的成绩必须进入 Review 页面查看原因、填写备注并逐项确认原因后才能正式确认。教师修改调用乐观版本草稿接口并追加审计记录；人工确认或满足高置信度自动确认规则的自动确认均由 `GradingResultService` 生成不可变正式成绩（并在审计中区分 `teacher` 与 `system/auto-high-confidence`），再把 job 同步为 `completed`。

批次列表的批量确认按当前归属、草稿版本和正式复核约束逐项检查。只接受明确免复核且无复核原因的草稿。冲突或需要复核的条目单独返回跳过原因，其余合法项可继续确认并重建汇总。

## Web 答疑会话

同一`SessionService`实例按`courseId + sessionId`串行化完成轮次追加、重命名和删除的读改写；失败操作释放锁，不同会话互不阻塞。删除后排队写入会重新读取并发现会话不存在，不能用旧快照重建文件。该锁是进程内协调，不用于多个独立服务进程共享写入同一Workspace。

每个会话保存`courseId`、创建时的`releaseId`、时间、可选的用户标题与最近 20 条用户/助手消息。助手消息只在结构化答案和引用均通过验证后写入；被用户停止的流式草稿不保存。会话始终按课程目录隔离，新的会话只绑定当时的 active release。标题只能由当前课程会话的重命名接口写入；删除只删除该会话文件，前端必须先获得二次确认。课程引用包含逻辑路径和行号；网络引用包含本会话`sourceId`、标题、URL和已读行号，不持久化完整网页正文。读取旧会话时，缺少`type`的历史引用按课程引用兼容处理。

## 知识版本规则

- Agent只能写当前Import的staging目录。
- 课程可同时存在多个`ready`状态草稿；管理页按课程列出草稿并在刷新后恢复最近更新的一份。
- 从release发起修改时，Service读取该release的受控目录并创建新的Import/staging；新Import通过`baseReleaseId`记录来源，原release与active指针保持不变。
- 草稿正文保存必须携带`expectedVersion`；成功保存后递增草稿版本，并以路径、来源章节和正文SHA-256共同重建manifest哈希。
- 草稿重命名或移动必须保留当前staging正文，不能从原始导入章节覆盖教师已经保存的修改。
- 教师可新增或移出草稿文档，余下文件仍须通过受控路径、标题、大小和重复校验，且每份保留的草稿至少含一篇文档。手工修改重算草稿的逐文件哈希和 manifest，重新整理从原始导入源重建草稿，覆盖当前文档的增删和修改。工作台要求教师确认，并提交打开确认框时的草稿版本。未发布草稿可整份删除，历史发布版本不可删除或覆盖。
- 发布前校验文件、链接、图片、manifest及哈希。
- release不可变；修改课程资料产生新release。
- `active.json`只保存活动release及manifest哈希；读取时必须与release元数据的manifest哈希匹配。
- 新release的 `manifest.json` 索引完整内容由release哈希绑定，并保存逐文件正文SHA-256；读取active release时验证active指针、release元数据、索引和完整树，不扫描所有正文。QA搜索或读取每篇正文前按索引校验该文件哈希，`MaterialService.readReleaseContent`也只在目标正文校验通过后返回内容。旧格式release没有逐文件索引时，持久`MaterialService`实例首次读取会全量扫描正文并缓存通过release/manifest哈希校验的逐文件预期哈希；之后每次仍验证active指针、release元数据和由原始draft保护的树，且在实际使用目标正文前重新校验该文件哈希。缓存不改写旧release；缺少原始draft或树不一致时拒绝读取。回滚前验证目标release，回滚只切换active指针，不修改历史release。

## Rubric规则

冻结时按去重后的 warning code 集合确认；同一code在多个criterion产生警告只需确认一次，缺少或多余code仍拒绝冻结。

- 新建评分标准 Assignment 必须绑定教师明确选择的课程；评分标准页面读取课程列表，并允许在没有课程时直接创建后选中。为兼容旧客户端，请求省略`courseId`时仅在 Workspace 恰好存在一门课程的情况下自动绑定，多课程或无课程时拒绝推断。
- Assignment的作业要求与参考资料至少存在一项；仅有参考资料时允许要求为空。
- `design-session.json`保存已选评分制度和最近40条用户/助手消息。助手消息只保存完成轮次的最终文案、程序生成的固定处理阶段摘要、工具活动摘要和可选问题选项；Provider原始文本、失败或中止轮次不保存。
- 咨询、审阅或解释类轮次保存教师问题和Agent最终回复，但不写入评分标准草稿，也不递增草稿版本；只有明确的创建或修改请求才允许产生新草稿。
- 已选评分制度在存在草稿或冻结版本后不可改变；重进会话只恢复本地状态，不触发模型调用。
- 草稿写入使用`expectedVersion`乐观并发；冻结后删除可编辑草稿并写入带哈希的不可变`rubric-vN.json`。
- 从冻结版本创建修订会复制为新的草稿并记录`baseRubricVersion`，不会覆盖历史版本。
- 删除评分会话必须先由前端二次确认；服务端删除整个受控Assignment目录，因此参考资料、`design-session.json`聊天记录、当前草稿和全部冻结正式版本会一并永久删除，不提供回退。
- 冻结的JSON是评分规则事实来源；Markdown是包含评分等级、证据要求、加/扣分、总分封顶与重叠组语义的可读导出。嵌套规则不使用CSV作为事实来源。
- `schemaVersion: "2.0"` 是新草稿与修订草稿的规范格式；已冻结的 `1.0` 版本保持不可变、只读兼容加载，不原地改写。基于 `1.0` 冻结版本创建修订时自动无损升级为 `2.0` 草稿。
- 已定稿版本可复制到活跃课程，产生独立评分标准与初始可编辑草稿。复制历史 `1.0` 时升级副本为 `2.0`，来源版本保持不可变。
- `2.0` 主体评分项移除全局 `partialCreditAllowed`，采用 `levels`（按档定分，含 0/满分二档）或 `scored`（区间/连续打分，步长 `step: 1 | 0.5 | 0.1 | 0.01`，默认 `0.5`，参考分档不重叠即可并按 `step` 判定衔接）。
- `2.0` 扣分规则与奖励规则统一使用单一 `policy`：`fixed`（固定一次 `amount`）、`per-occurrence`（按次累计 `unitAmount` 至 `maxAmount`）或 `range`（按 `step` 在 `[minAmount, maxAmount]` 内酌情取值）。历史 `1.0` 规则继续通过共享规则引擎 [rubric-engine.ts](../src/schemas/rubric-engine.ts) 兼容执行。
- `2.0` 支持可选一等规则 `scoreCaps`（条件总分封顶）；Agent 仅判断是否触发，程序在计算最终总分时执行封顶。
- 批改Agent默认在冻结规则允许时按证据和严重程度使用区间内具体分值，不把区间规则简化成`0/上限`二选一；满分只用于有充分证据证明完整达到最高标准的项目。固定一次与按次规则仍必须严格使用冻结金额或增量。
- 区间/连续得分的 `selectedLevelId` 由程序在校验草稿时按 `score` 自动推导并同步；按档定分项严格校验分值与冻结档位一致。
- 减分制显式记录每条规则是否触发、实际扣分（及可选次数 `occurrences`）、证据和置信度。
- 新批改草稿的默认证据是结构化评分分析论据，包括作业表现观察、冻结标准对应关系和具体分值理由；它是面向教师的简明可审计结论，不是模型隐藏思维链。原文行号、短引文和图片只作为可选佐证；历史结果继续兼容原有文本与图片证据。
- 同一`overlapGroup`默认只触发一条规则，除非冻结Rubric明确允许累计。
- 总分、重复扣分、总分封顶和置信度聚合由程序计算。

评分标准精确Schema以`src/schemas/rubric.ts`（`2.0`）、`src/schemas/rubric-v1.ts`（`1.0` 只读兼容）与`src/schemas/rubric-engine.ts`（共享规则引擎）为事实来源；批改Schema以`src/schemas/grading.ts`为事实来源。本文件只维护不变量。

## M4单份批改存储

一个批改会话绑定唯一课程、一个评分标准Assignment的冻结版本、一名学生、一份不可变原文件和一个当前Markdown提交版本。`batchId`、`studentKey`与会话ID均由程序生成，姓名和学号不参与路径拼接。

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

提交转换状态由程序维护：`queued → running → ready`是成功路径；暂时性基础设施错误在自动重试期间进入`waiting_for_converter`，工作器停止（包括自动重试耗尽或处理超时）后进入`conversion_failed`，保留原安全错误码和`retryable: true`，清除下一次自动重试时间。该失败终态不再自动恢复，可由教师删除或手动重试；手动重试重置尝试次数并复用不可变原件。启动恢复将旧的耗尽waiting会话转为同一终态。明确文件解析失败、不可变原件缺失也进入`conversion_failed`，但`retryable: false`；转换结果未通过本地安全或格式校验进入`result_rejected`，必须重新上传。提交、状态轮询和结果下载发生暂时性网络错误时，均按5秒、30秒、2分钟的默认退避序列在配置的次数上限内自动重试。任务在状态完成后、下载结果前丢失时从不可变原件受限重提，不得误记为安全拒绝。评分和作业命名只允许读取`ready`提交。

`grading_sessions`同时保存转换尝试次数以及可选的安全错误代码、教师可读固定消息、可重试标记、最后失败时间和下次重试时间。不得保存转换供应商的原始异常、学生正文或外部响应；重试和成功完成会清除旧错误字段。迁移前的通用`failed`记录根据是否已有外部任务ID迁移为等待服务或终态失败，并使用明确的历史兼容错误码。

已开始批改的提交与已确认结果不原地覆盖；教师选择“创建提交修订”或“创建结果修订”时，系统从当前锁定Markdown及其受控图片资源创建新的单份批改会话，原会话及正式JSON保持只读。`submissionHash`始终包含原件、当前Markdown和资源路径/内容哈希。相同会话同一时刻只允许一个排队或运行中的Agent run，grade与chat运行都会持久化`activeRunId`供页面恢复。

批改失败、显式取消或服务重启中断后，原锁定提交可在同一会话重新排队；已有草稿的修订轮次仍可再次进入`waiting_for_teacher`。重启恢复会清理中断run的活动索引，尚未执行的queued run保留活动索引并继续单线程执行。

会话列表可按`assignmentId + rubricVersion`精确筛选。重命名只修改会话显示名；删除会话会级联删除该会话的转换任务和Agent事件，并移除由程序ID定位的提交与结果目录，不删除共享Assignment或冻结评分标准。转换、作业命名或批改仍活动时不得删除；转换已失败或结果已拒绝时，尚未开始的pending命名不阻止删除。提交版本文件写入、手动转换重试与删除共用会话级互斥锁，删除取得锁后以数据库CAS写入`deletion_pending`墓碑阻止其他任务准入，再清理由程序ID定位的目录，全部清理成功后删除数据库行。清理失败保留墓碑和目录定位信息，允许再次执行删除；对已彻底删除的会话重复删除按成功处理，便于上层持久化协调记录在跨服务崩溃后完成收尾，不得留下无法通过服务恢复的孤立敏感目录。

正式成绩首次确认校验当前草稿的`expectedVersion`；重复确认也必须匹配正式结果的版本。同版本重试可补齐Markdown、审计与SQLite终态，版本不匹配返回冲突，不触发恢复写入。

读取已确认结果时必须校验结构和 `resultHash`；损坏或改写的 JSON 不得被恢复流程、Markdown 重建或 CSV 导出当作正式成绩。CSV导出支持三种范围：学生范围使用同一课程与学号聚合其全部已确认作业（涉及多份评分标准时前端自动使用跨标准汇总预设，保留身份与汇总得分等列，支持按需展开逐项明细）；评分标准范围使用精确的`assignmentId + rubricVersion`聚合全部已确认学生结果；批次范围按指定`batchId`聚合，默认仅读取校验通过的已确认结果JSON，仅当显式开启`includeUnconfirmed`处理汇总时才会补充读取待复核草稿。可选导出列包括 AI 评语摘要、教师复核备注、实际批改来源和确认时间。确认时间统一按 UTC 输出，待复核行的确认时间和复核备注留空。预览的及格率和五段分布按得分除以满分计算，满分为零的记录不参与该统计。CSV不是事实来源。

## Job状态机

```text
pending → running
running → waiting_for_teacher | completed | needs_review | failed | pending
waiting_for_teacher → pending | cancelled
failed → pending | cancelled
needs_review → completed
pending → cancelled
```

- `running → pending`只允许在租约过期且不存在有效正式结果时发生。
- 暂停批次只停止领取新job，不强制中断运行中的请求。
- 自动重试复用同一job ID和幂等键，默认最多3次。
- 参数、权限和Schema错误不自动重试。

## 文件与SQLite协调

正式结果先在目标目录写临时文件并原子rename，再以SQLite事务提交终态和`resultHash`。启动时：

1. 校验正式结果文件及哈希；
2. 有有效结果而job未提交时补写终态；
3. 无有效结果且租约过期时重新排队；
4. 清理无引用临时文件；
5. 根据job和结果重新计算批次计数；M4 会话更新草稿或确认结果时同步触发 `syncSessionResult`，列表读取亦结合会话终态协调未确认与已确认数量。

数据库Schema发生变化时必须使用版本化迁移，并同时更新本文件、迁移测试和恢复测试。

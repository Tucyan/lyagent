# 批量上传、调度与恢复

[身份与存储](../domain-and-storage.md#领域对象) · [上传服务](../../src/services/grading-batch-upload-service.ts) · [批次服务](../../src/services/grading-batch-service.ts) · [M5 验收](../../docs/acceptance/M5-batch-grading.md)

批次只编排[单份会话](grading.md)。同一批次绑定一份作业和一个冻结版本，接受 1–120 名成员，并发 1–8。每个会话有自己的原件、草稿、工具上下文和正式结果，批次不合并学生正文，也不扩大文件访问范围。

## 上传草稿

同一工作区的浏览器可通过 `GET /api/grading/batch-uploads?courseId=…` 查找当前课程全部未提交草稿。服务按课程下的评分表过滤，仅返回草稿 ID、标题、评分表 ID 和版本。选择后读取详情。浏览器只记住上次打开的草稿 ID，「保留草稿并返回」清除此指针，提交或取消后草稿退出列表。尚未上传的文件和未保存的输入无法跨浏览器恢复。

`grading_batch_uploads` 和 `grading_batch_upload_items` 记录可恢复状态，文件暂存于 `batch-uploads/`。每项从 `pending` 开始，按需补身份（`identity_required`）、转换（`converting`）和命名（`naming`），最后就绪（`ready`）或失败（`failed`）。共享附件按每份 Markdown 的实际引用筛选。

| 操作 | 并发与中断处理 |
|---|---|
| 单项处理 | 同一项的替换、处理、补身份、重试与移除共用串行锁，不同项可并行。旧处理不得覆盖新文件状态。 |
| 替换文件 | 先校验报告和附件并暂存完整新集合。`grading_batch_upload_replacements` 记录准备与清理意图。无效替换保留原就绪项。准备阶段中断恢复原文件。 |
| 切换后清理 | 切换文件并提交 `pending` 和清空旧 `session_id` 的变更，再删除旧会话。失败保留清理记录重试，不能回滚到已部分删除的会话。日志 ID 只接受 UUID，路径必须经过 SafeFilesystem。 |
| 提交或取消 | 按项 ID 固定顺序取得该草稿的全部项锁，锁内重读。提交只接受全部保留项就绪。取消或移除默认保留已创建会话。 |
| 创建正式批次 | SQLite `immediate` 事务创建批次和任务、预留会话、写入 `committed_batch_id` 并将项置为 `committed`。失败可重试，重复提交返回同一批次。自动确认设置由上传草稿传入批次。 |

## 批次 Job 状态机

`grading_batches` 管理 `draft`、`running`、`paused`、`completed`。`grading_batch_jobs` 持有成员关系、尝试号、下一轮消息和租约。预留与单份运行、删除的准入检查在 SQLite 事务内互斥。已预留的会话禁止从单份入口直接启动、对话或删除。

```text
pending → running
running → waiting_for_teacher | needs_review | completed | failed | cancelled
running → pending                 租约失效且仍可尝试
waiting_for_teacher → pending     教师回答后继续批改
needs_review → completed          正式确认
needs_review | failed → pending   受限重试
```

- 排队任务实际开始时才领取，领取递增尝试号。每项初始有一次运行和两次失败重试机会。每次有效教师回答只追加一次续跑机会，重复回答不会重复追加。暂停期间回答后仍须恢复批次。等待教师、待复核和失败均不占并发槽。见[并发回归](../../tests/grading/services/grading-concurrency.test.ts)和[旧任务恢复](../../tests/grading/services/grading-state-machine.test.ts)。
- 领取后续租。写快照、报告失败和提交终态都受租约拥有者及尝试号约束。旧执行不能覆盖后来尝试的文件或状态。
- 暂停只阻止新领取。运行中或暂停的批次在没有 `pending` 和 `running` 后可进入 `completed`，此时仍可能有待教师回答、待复核或失败项。
- 列表确认携带选中时的草稿版本，仅允许明确标记 `requiresReview: false` 的项。版本变化、已确认或需个别复核的项单独跳过。详情中的分数、置信度和复核原因读取当前会话结果。确认或修改后用 `syncSessionResult` 同步状态和计数。

## 快照与汇总

```text
workspace/batch-grading/{batchId}/
├── results/{jobId}-attempt-{attempt}.json
├── results/{jobId}-attempt-{attempt}.md
└── summary.csv
```

[汇总服务](../../src/services/grading-summary-service.ts)按批次和尝试隔离快照，读取时核对 SHA-256 与尝试号。快照 Markdown 和带 UTF-8 BOM 的 `summary.csv` 可从当前尝试的有效 JSON 由单写者重建。启动和导出会依据最新会话草稿或正式结果刷新快照。

处理汇总包含待复核和已确认的结果。[正式成绩导出](grading.md#导出范围)默认只读已确认的单份 JSON，不覆盖处理汇总。

## 启动恢复

1. 对排队和运行中的任务查找当前尝试的有效快照，必要时补建 Markdown。无快照时读取单份结果或草稿，有有效结果就写快照，避免再次调用模型。
2. 已确认结果协调到 `completed`，草稿协调到 `needs_review`，释放租约。没有结果的遗留运行租约按剩余尝试次数回到 `pending` 或转为 `failed`。
3. 刷新批次结果与汇总，重新判断是否结束。只有仍在运行的批次继续调度。用[恢复测试](../../tests/grading/services/grading-recovery.test.ts)和[并发测试](../../tests/grading/services/grading-concurrency.test.ts)核对中断点。

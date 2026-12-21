# 单份批改、确认与成绩导出

[身份与存储](../domain-and-storage.md#领域对象) · [会话服务](../../src/services/grading-session-service.ts) · [批改路由](../../src/api/grading-routes.ts) · [M4 验收](../../docs/acceptance/M4-single-grading.md)

批改接口共用[请求结构](../../src/api/grading-request-schemas.ts)，[批量批改与上传](../../src/api/grading-batch-routes.ts)和[成绩导出](../../src/api/grading-export-routes.ts)分别注册。创建会话前先做[提交预检](../../src/services/prepare-submission.ts)，文件签名与引用资源规则见[提交校验](../../src/services/submission-validation.ts)。会话服务负责状态变更和事务，[会话查询与插入](../../src/services/grading-session-store.ts)和[转换状态持久化](../../src/services/grading-conversion-store.ts)复用同一数据库连接，[会话模型](../../src/services/grading-session-model.ts)负责记录映射。

## 提交文件

[身份解析](../../src/services/student-identity-service.ts)要求姓名和学号成对填写。两项都留空时先解析标准文件名，再尝试可用的受限正文摘要，最后才调用已配置的识别客户端。识别出的身份只作业务字段，不能用于授权或生成文件路径。见[身份回归](../../tests/grading/services/student-identity.test.ts)。

每个会话绑定课程、冻结评分表版本、一名学生、不可变原件和当前 Markdown 提交版本。路径中的 `batchId` 是该会话的存储键。下图列出主要文件。

```text
assignments/{assignmentId}/
├─ submissions/{batchId}/{studentKey}/
│  ├─ metadata.json
│  ├─ original/submission.{ext}
│  └─ converted/submission-vN.md + assets/*
└─ results/{batchId}/
   ├─ {studentKey}.draft.json
   ├─ {studentKey}.confirm-commit.json   # 确认期间的临时记录
   ├─ {studentKey}.json
   ├─ {studentKey}.md
   ├─ sessions/{studentKey}.json
   └─ audit/{studentKey}.jsonl
```

`grading.sqlite` 中的 `grading_sessions`、`grading_jobs`、`agent_runs` 和 `agent_run_events` 记录会话、转换、运行和可恢复事件。正式结果与审计正文保存在受控文件中。

## 转换与命名

[提交转换服务](../../src/services/submission-conversion-service.ts)处理[支持的格式](../development.md#文档格式支持)。只有 `ready` 提交可供命名与批改。`submissionHash` 绑定原件、当前 Markdown 及资源路径和内容哈希。

| 场景 | 状态与下一步 |
|---|---|
| 直接提交 | Markdown、TXT 和受支持图片创建后直接就绪。图片另存受控 `converted/assets/original.{ext}`，规范正文引用该资产。 |
| 需要解析 | `queued → running → ready`。`metadata.json` 可含 `documentMeta`，标明 PDF 页数、逐页字符数和 `lowTextPages`。 |
| 暂时性失败 | 自动退避期间为 `waiting_for_converter`。在次数与超时预算内重试，任务丢失可从不可变原件受限重提。进程内任务缓存不跨进程保存。 |
| 停止自动重试 | `conversion_failed` 且 `retryable: true`。保留安全错误码，清空下次重试时间。教师可删除或手动重试，重置尝试数并复用原件。旧的耗尽等待记录启动时也转入此状态。 |
| 解析失败或原件缺失 | `conversion_failed` 且 `retryable: false`。安全或格式校验不通过进入 `result_rejected`，需更正后重新上传。 |

错误只持久化固定安全说明、状态、尝试计数与时间。重试或成功后清理旧错误。旧版通用失败记录按是否已有任务 ID 迁移。

[命名服务](../../src/services/submission-title-service.ts)区分会话显示名 `title`、个人报告名 `submissionTitle` 和评分表作业名 `Assignment.title`。手填报告名跳过命名。留空时从 `pending` 比较并更新为 `resolving`，成功调用 `set_submission_title` 后才是 `resolved`。正文与文件名冲突时优先正文，无法看图时可用文件名。失败或重启遗留的处理中任务转 `failed` 并允许重试，历史缺失字段按 `pending` 处理。

## 运行、修订与删除

- [后台运行](../../src/services/grading-run-service.ts)按会话限制同一时刻最多一个排队或运行中的任务。grade 和 chat 都保存 `activeRunId`。单份默认单并发，已领取任务重启标记 `INTERRUPTED` 并清理活动索引，未领取任务继续排队。失败、停止或中断后可在锁定提交上重试。
- 已开始批改的提交不可原地替换。编辑副本或重批副本根据锁定 Markdown 和受控资源创建新会话，原结果保持只读。属于[批次](batches.md)的会话从批次入口继续处理。
- 活动转换、命名或批改阻止删除。转换失败或结果被拒绝时，尚未开始的命名不阻止删除。提交写入、手动重试和删除共用会话级互斥锁。
- 删除先以条件更新写入 `deletion_pending` 阻止新任务，再清理提交、结果、转换任务和运行事件，最后删除数据库记录。保留共享评分表。失败保留墓碑和定位信息，重复删除已清理会话按成功处理。

## 正式结果发布

[结果服务](../../src/services/grading-result-service.ts)按会话串行化写入。[计分与证据](rubric.md#计分边界)由程序校验。教师修改用预期版本并追加审计，复核时确认每个原因并填写备注。符合[自动确认条件](../architecture.md#批改发布)的结果也走同一发布逻辑。

复核策略第 4 版之前的未确认草稿读取时，依据冻结评分表、锁定作业与原始逐项判断在内存中重算置信度和复核原因，并保留原有复核原因。若旧草稿缺少现行标准要求的逐点判断或存在疑似重叠扣分，保留原分数并转人工复核。若作业哈希或总分与原始判断不一致则拒绝继续处理。读取不会改写草稿文件、版本或已确认成绩。见[旧草稿回归](../../tests/grading/services/grading-auto-confirm.test.ts)。

1. 首次确认匹配草稿 `expectedVersion`。先写含版本与结果哈希的确认记录，再发布正式 JSON。自动确认在正式 JSON 落盘前失败，仍可人工确认草稿。
2. 有效 JSON 发布后补齐 SQLite 确认状态、按结果哈希去重的审计和反馈 Markdown，最后清理确认记录。`confirmationMode` 区分 `manual` 与 `auto`，旧结果缺省为人工确认。
3. 读取时核验结构与 `resultHash`。同版本重复确认可修复缺失的派生数据，版本不符则拒绝且不触发修复。损坏的 JSON 不参与恢复或导出。已确认分数变更通过创建修订完成。

## 导出范围

[导出服务](../../src/services/grading-csv-export-service.ts)以同课程学号、精确评分表版本或正式批次筛选。默认只读校验通过的正式结果。仅批次显式开启 `includeUnconfirmed` 才包含待复核草稿。与[批次处理汇总](batches.md#快照与汇总)分开核对。

导出前预览所选行列，跨评分表同名项目需区分。混合批次强制包含复核状态，下载名含「含未确认成绩」，提示数量只统计筛选后勾选的待复核记录。CSV 使用 UTF-8 BOM，正确处理引号、换行与公式注入。导出与批次汇总的置信度按 0–1 数值保留最多四位小数，消除浮点噪声后截断。原始 JSON 与自动确认判断仍使用原值。字段与边界见[导出测试](../../tests/grading/services/grading-csv-export-service.test.ts)。

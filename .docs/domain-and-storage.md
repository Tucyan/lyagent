# 领域与存储

先确定数据由谁写、按哪个 ID 隔离，再看对应状态机。教师端的文件与 SQLite 分工见 [ADR-0001](decisions/0001-filesystem-and-sqlite-boundary.md)。所有路径均相对各自 Workspace，业务文件操作遵守[文件安全](operations-and-security.md#文件安全)。

## 领域对象

| 对象 | 定位方式 | 容易混淆的边界 |
|---|---|---|
| [课程与知识](domains/knowledge.md) | `courseId` 下的 `importId` 或 `releaseId` | 草稿可以并存，答疑只使用当前活动版本 |
| 答疑会话 | 教师按 `courseId + sessionId`，学生再加 `userId` | 保留的历史消息不赋予旧版本的读取权 |
| [评分表](domains/rubric.md) | `assignmentId + rubricVersion` | 修订产生新版本，已有批改仍绑定原冻结版本 |
| [单份批改](domains/grading.md) | `sessionId`，提交目录另用 `batchId + studentKey` | 存储键由程序生成，姓名、学号和作业标题都不能拼入路径 |
| [批量上传](domains/batches.md#上传草稿) | `uploadId + itemId` | 上传草稿可恢复，提交后才绑定正式批次 |
| [正式批次与任务](domains/batches.md#批次-job-状态机) | 正式 `batchId` 下的 `jobId`，快照再区分尝试号 | 同一会话最多属于一个批次，批次内学号唯一 |

**两个 `batchId` 的区别**　[创建会话](../src/services/grading-session-service.ts)时即生成提交存储用的 `batchId`，独立会话也有这个字段。[批改 API](../src/api/grading-routes.ts) 返回的 `owningBatchId` 才表示正式批次归属。定位作业原件用前者，判断能否从单份页面启动任务用后者。

## 教师 Workspace

```text
workspace/
├─ config/                         # app.json，发布启动器另写 runtime.json
├─ inbox/materials/{importId}/       # 导入元数据与受控原件
├─ knowledge/{courseId}/            # course.json、active.json、staging/、releases/、slide-images/
├─ assignments/{assignmentId}/       # 作业元数据、资料、评分表、提交和评分结果
├─ sessions/web/{courseId}/          # 教师答疑会话
├─ batch-uploads/{uploadId}/         # 批量上传草稿文件
├─ batch-grading/{batchId}/          # 批次尝试快照与处理汇总
└─ grading.sqlite                   # 单份与批次控制状态
```

开发和发布模式的 Workspace 根目录及覆盖方式见[本地开发](development.md)。具体批改文件布局见[单份批改存储](domains/grading.md#提交文件)。

课程重命名和归档按课程串行更新元数据。永久删除前，教师端会检查工作台正在处理的请求和该课程的批改、解析任务，并在清理期间拒绝可能写入教师 Workspace 的请求。批次快照、汇总 CSV 和上传目录清理完成后才移除对应 SQLite 记录。会话清理失败时保留删除标记，重试时继续处理。独立部署的学生端副本由学生端管理。

## 学生端 Workspace

学生答疑以 `userId + courseId` 隔离，历史以 JSON 存在 `student-sessions/{userId}/{courseId}/{sessionId}.json`。`state/student-portal.sqlite` 保存账号、登录会话、课程访问许可、邀请码、同步令牌记录、额度策略和用量账本。学生端按课程从 `knowledge/` 读取当前 active release。两个入口从同一仓库使用默认 Workspace 时，学生端直接读取教师端发布的 `knowledge/`。学生端使用独立 Workspace 时，由教师端主动推送已发布知识版本。并行开发的独立目录设置见[本地开发](development.md#独立学生端)。

## SQLite 升级与启动恢复

[版本定义](../src/core/versions.ts)列出支持的上限。[教师库迁移](../src/services/grading-schema.ts)保留同一个 `grading.sqlite` 的三组入口。会话和批次共用 `PRAGMA user_version`，历史上任一组都能将它写成 7，不能凭该数字跳过另一组的建表和缺列检查。批量上传单独使用 `grading_batch_upload_schema_migrations`。[学生库](../src/student/db/student-db.ts)使用独立的 `schema_migrations`。

每个入口在一个 SQLite 立即事务内检查版本、补表或列并写入本组记录。失败回滚并关闭该连接，已完成的其他入口保持原状。版本高于程序支持范围时停止，先核对应用版本和备份，禁止手工调低版本号。每次启动仍需恢复上次中断的作业命名和旧版失败状态。该事务不覆盖文件系统，跨文件恢复仍遵守下文的协调规则。

[迁移回归](../tests/engineering/schema-migrations.test.ts)覆盖空库、旧库缺列、不同入口顺序、重复运行、中断回滚与高版本拒绝。新增升级时同步核对历史数据和迁移标记。

## 事实来源

| 要回答的问题 | 首先读取 | 可重建或派生 |
|---|---|---|
| 当前可引用哪份资料 | `active.json` 和校验通过的 release | 目录缓存、检索结果 |
| 按什么计分 | 冻结的 `rubric-vN.json` | 可读 Markdown、页面预览 |
| 哪个分数已确认 | 通过结构和 `resultHash` 校验的正式 JSON | 学生反馈 Markdown、正式成绩 CSV |
| 谁修改或确认过 | 会话下的审计 JSONL | 复核记录展示 |
| 谁能领取或继续任务 | SQLite 中的会话、预留、任务和租约 | 进度与状态计数 |
| 批次处理到什么程度 | 当前尝试的有效 JSON 快照，按最新会话结果刷新 | 快照 Markdown、含待复核项的 `summary.csv` |

## 文件与 SQLite 协调

文件发布与数据库提交之间可能中断。排障时先区分以下情形，避免重复调用模型或丢失已提交结果。

| 中断场景 | 协调入口 |
|---|---|
| 发布目录已生成，活动指针或导入记录未更新 | [候选版本、指针和重试](domains/knowledge.md#教师发布与回滚) |
| 正式 JSON 已写，状态、审计或 Markdown 未齐 | [同版本确认与修复](domains/grading.md#正式结果发布) |
| 上传项替换或正式批次提交中断 | [替换日志和提交事务](domains/batches.md#上传草稿) |
| 批次进程退出，任务仍在运行 | [先校验结果，再处理租约](domains/batches.md#启动恢复) |

数据库结构变化使用版本化迁移并覆盖旧数据恢复。操作前查阅[启动恢复与数据保留](operations-and-security.md#启动恢复与数据保留)，不得直接改库或手改正式 JSON。

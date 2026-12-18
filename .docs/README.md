# 工程文档入口

[仓库约束](../AGENTS.md)适用于所有任务。首次运行看[本地开发](development.md)，了解全局看[系统架构](architecture.md)。修复具体问题时，从下表选一行，先用对应测试复现，再沿源码查找写入点或权限检查。

## 按任务查找

| 任务与维护位置 | 从哪里读代码 | 从哪个测试开始 |
|---|---|---|
| [工作台、路由与样式](frontend.md) | [教师入口](../web/src/App.tsx) · [学生入口](../web-student/src/App.tsx) | [直达路由](../tests/ui/web-assets.test.ts) · [异步状态](../tests/ui/frontend-async-state.test.ts) |
| [导入、修订、发布与回滚](domains/knowledge.md#知识版本规则) | [MaterialService](../src/services/material-service.ts) | [发布一致性](../tests/knowledge/knowledge-release.test.ts) |
| [答疑、引用与会话](domains/knowledge.md#web-答疑会话) | [答疑 Agent](../src/agents/course-qa/agent.ts) · [知识读取](../src/services/knowledge-service.ts) | [教师答疑](../tests/qa/course-qa-api.test.ts) · [学生答疑](../tests/student/student-quota-and-qa.test.ts) |
| [评分表、冻结与计分](domains/rubric.md) | [版本管理](../src/services/rubric-service.ts) · [规则引擎](../src/schemas/rubric-engine.ts) | [版本](../tests/rubric/rubric-versioning.test.ts) · [计分](../tests/grading/services/grading-result.test.ts) |
| [文档解析与视觉工具](development.md#文档格式支持) | [解析器](../src/services/local-document-parsers.ts) · [提交转换](../src/services/submission-conversion-service.ts) | [格式](../tests/documents/local-document-parsers.test.ts) · [访问范围](../tests/grading/services/grading-tools.test.ts) |
| [单份批改、复核与导出](domains/grading.md) | [会话](../src/services/grading-session-service.ts) · [正式结果](../src/services/grading-result-service.ts) | [确认](../tests/grading/services/grading-result-service.test.ts) · [导出](../tests/grading/services/grading-csv-export-service.test.ts) |
| [批量上传、调度与恢复](domains/batches.md) | [上传草稿](../src/services/grading-batch-upload-service.ts) · [批次](../src/services/grading-batch-service.ts) | [替换与提交](../tests/grading/services/grading-batch-upload-service.test.ts) · [恢复](../tests/grading/services/grading-recovery.test.ts) |
| [学生账号、配额与知识同步](operations-and-security.md#独立学生端安全边界) | [学生路由](../src/student/routes/) · [学生服务](../src/student/services/) | [权限](../tests/student/student-auth-and-accounts.test.ts) · [同步](../tests/student/student-knowledge-sync.test.ts) |
| [模型、预算与工具边界](architecture.md#模型与工具) | [运行时](../src/models/runtime.ts) · [执行预算](../src/core/agent-execution-budget.ts) | [模型路由](../tests/config/model-runtime.test.ts) · [预算](../tests/core/agent-execution-budget.test.ts) |
| [配置与凭据](operations-and-security.md#密钥和敏感数据) | [配置事务](../src/services/model-config-service.ts) | [回滚](../tests/config/model-config-transaction.test.ts) |
| [存储与身份](domain-and-storage.md) · [文件安全](operations-and-security.md#文件安全) | [SafeFilesystem](../src/core/safe-filesystem.ts) | [真实路径](../tests/core/safe-filesystem-realpath.test.ts) |
| [Windows 启动与发布](operations-and-security.md#验证-windows-发布包) | [启动器](../src/launcher.ts) · [打包](../scripts/release/build-release.ps1) | [启动](../tests/engineering/launcher-entry.test.ts) · [发布](../tests/engineering/release-build.test.ts) |

[测试与验收](testing.md)列出定向运行方式、跨模块回归风险与交付检查。界面操作见[教师使用说明](../docs/使用说明书.md)。

## 范围与证据

| 想确认什么 | 以哪里为准 |
|---|---|
| 产品目标、排除项、量化门槛 | [产品计划](../plan.md) |
| 早期设计和当前实现不一致时如何处理 | [系统设计复审与复现实验](../docs/research/2026-12-18-system-review.md) |
| 批改研究依据与后续验证 | [论文与项目假设](../docs/research/2026-12-18-grading.md) · [MVP 后的里程碑](../docs/superpowers/plans/2026-12-18-grading-milestones.md) |
| 能否开始下一阶段、哪些结论待确认 | [里程碑总览](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md#里程碑总览)及其链接的用户结论 |
| 某阶段怎么实施 | [实施计划目录](../docs/superpowers/plans/README.md) |
| 某版本实际测过什么 | [验收用例与证据](../docs/acceptance/README.md)，结合报告中的版本和环境判断 |
| 为何作出长期选择 | [架构决策](decisions/README.md)。早期方案及旧版操作见[历史归档](../docs/archive/README.md) |

## 维护规则

1. **确认现状。** 用最小测试验证实际行为。精确字段、默认值、命令以 Schema、代码和 [npm 脚本](../package.json)为准。与已确认需求不符时，保留验收标准并记录差异，先补回归测试。
2. **更新对应页面。** 调用方向写架构，身份和落盘规则写领域页，环境写开发指南，权限和恢复操作写运行指南，测试策略写测试页。用户操作变化同步改使用说明和当前用例。链接到定义处，避免多处复制。
3. **保持可追溯。** 未来能力写计划。保留已签署结论和当时的实测证据。被替代的方案移入归档，修正相对链接与截图引用。仅跨模块且难以撤销的选择新增 ADR。
4. **验证交接。** 新工程页从本入口或现有工程页链接。按[文档检查](testing.md#文档检查)核对链接和示例，交付时说明已验证范围与未验证项。

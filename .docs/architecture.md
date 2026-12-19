# 系统架构

教师工作台与学生端是独立的 Fastify 应用，各自服务 React 页面。两端复用知识读取和课程答疑，账号、凭据、会话与运行配置分开管理。

## 组件与调用路径

| 入口 | 组装与职责 | 数据边界 |
|---|---|---|
| [教师进程](../src/main.ts) | [教师 API](../src/api/server.ts)挂载课程、知识、答疑、评分表和设置接口，委托[批改路由](../src/api/grading-routes.ts)组装单份与批次服务 | [教师 Workspace](domain-and-storage.md#教师-workspace) |
| [学生进程](../src/student-main.ts) | [学生 API](../src/student/server.ts)挂载登录、管理员、课程、答疑和同步路由 | [学生端 Workspace](domain-and-storage.md#学生端-workspace) |
| [Windows 启动器](../src/launcher.ts) | [监督进程](../src/launcher/supervisor.ts)按规范 Workspace 身份取得互斥锁，在 3001–3010 中实际绑定可用环回端口，启动教师进程并核验健康状态与实例身份 | [运行和发布](operations-and-security.md#验证-windows-发布包) |

教师端 [DashboardService](../src/services/dashboard-service.ts)只聚合受控元数据、计数和截断的最近活动，单门课程损坏时隔离为 `unavailable`。首页统计不触发模型或外部请求。两端页面定位见[前端开发](frontend.md)。

## 依赖方向

`npm run architecture:check` 用 [TypeScript 语法树检查](../scripts/checks/architecture.ts)扫描两端和后端的运行时导入、再导出与字面量动态加载，检查相对导入的循环依赖，以及 Agent 与 Service 的直接依赖限制。纯类型引用不构成运行时依赖。动态拼接的模块名和运行时行为仍需代码审查。

```text
浏览器 → Fastify 路由 → 领域 Service → 受控文件 / SQLite
                     → Agent → 白名单 Tool → 领域 Service
应用入口 → 注入模型、搜索、文档解析和凭据适配器
```

- Web 请求直接进入业务路由。`src/core/` 中的消息总线与路由工具并非所有请求的必经层。
- 路由验证请求、授权并绑定上下文。确定性操作直接调用 Service。Tool 只适配输入输出，身份、资源范围和路径由服务端确定。Agent 不直接调用文件系统、数据库或网络客户端。
- Service 不反向依赖页面、路由、Channel 或具体 Agent 实现。存储层不回调 Agent。引入反向依赖前先考虑注入接口或事件，长期边界变化查阅[架构决策](decisions/README.md)。

## 模型与工具

| 任务 | 模型可以提出 | 程序负责 |
|---|---|---|
| [资料整理](../src/agents/material-import/agent.ts) | 章节组织与目录计划 | 使用当前导入的内容构建草稿，教师确认后[发布](domains/knowledge.md#知识版本规则) |
| [课程答疑](../src/agents/course-qa/agent.ts) | 检索、阅读、带来源的回答 | 限定活动版本及可读网页，核验[引用与会话](domains/knowledge.md#web-答疑会话) |
| [评分表设计](../src/agents/rubric-designer/agent.ts) | 澄清、咨询回复或结构化草稿 | 校验来源、制度、版本及[冻结条件](domains/rubric.md) |
| [作业命名与批改](../src/agents/assignment-grader/agent.ts) | 当前报告标题、分项判断、依据及待教师问题 | 区分命名与批改[工具集](../src/tools/grading/index.ts)，校验证据、重算、审计和确认 |

[执行预算](../src/core/agent-execution-budget.ts)限制每个任务的模型轮次、工具调用和总耗时，默认 64 轮、128 次、10 分钟。评分表续问和备用 Agent 共用预算。超限或取消中止模型，已经开始的工具执行结束前保留任务所有权，进入提交阶段的文件操作可能完成。

教师端[模型适配](../src/models/openai-compatible.ts)、设置验证和[学生身份识别](../src/services/student-identity-service.ts)共用[协议与地址规则](../src/config/model-base-url.ts)。`qwen-openai` 使用 Chat Completions，`openai` 的 API 根地址使用 Responses，完整的 `/chat/completions` 地址使用 Chat Completions。学生端单独读取[环境配置](../src/student/config.ts)。

命名与批改每次从主模型开始。当前适配器将主模型输入声明为纯文本，即使服务商支持图片，也需要单独配置视觉模型才能读图。`read_submission_image` 或 `render_document_page` 成功返回图片后，下一轮切换至已配置的视觉模型并保持到本次运行结束。视觉调用失败不自动回退。无视觉配置的处理见[作业与模型数据](operations-and-security.md#作业与模型数据)。

[模型运行时](../src/models/runtime.ts)在每次批改或追问开始时取得该课程当时的活动知识快照。批次冻结评分表，未统一锁定整批的参考资料版本。搜索服务可用时批改可获得[联网工具](../src/tools/grading/index.ts)，答疑页面的联网开关只控制该次答疑。

## 请求结束与任务结束

- 教师答疑和评分表设计的 SSE 连接负责展示。切换页面或断线后服务端可继续完成并持久化。显式停止按运行 ID 取消，未完成轮次不保存。学生端取消还涉及[额度处理](operations-and-security.md#独立学生端安全边界)。
- [批改后台任务](../src/services/grading-run-service.ts)独立于页面。按运行 ID 和事件序号回放安全摘要、模型回复、工具活动及 `model_switch`。单份与批次有不同的[恢复路径](domain-and-storage.md#文件与-sqlite-协调)。
- [文档解析](development.md#文档格式支持)通过可注入的 `DocumentConversionClient` 提供。实际教师入口使用进程内实现，解析方案的取舍见 [ADR-0004](decisions/0004-in-process-document-engine.md)。

## 批改发布

批次编排独立的单份会话。每名学生只在其会话上下文内取证。草稿按冻结规则校验，程序重算分数、置信度与复核原因，正式成绩统一交给 [GradingResultService](../src/services/grading-result-service.ts) 发布。

默认由教师确认。开启高置信度自动确认后，批次成员使用所属批次的设置，含从已有会话创建的批次。仅在本次已完成草稿提交、没有等待教师回答且满足以下全部条件时自动确认。

- 整体和最低单项置信度均按未舍入的值与所设阈值比较，默认分别为 0.85 和 0.70。界面显示百分比时最多保留两位小数，截去多余部分。
- 没有低置信度项、需复核事项或警告。
- 结果服务在自动确认的两个入口都检查会话或所属批次是否开启该选项。调低置信度门槛不能跳过[低分与扣分风险复核](domains/rubric.md#计分边界)。

精确判定见[评分契约](../src/schemas/grading.ts)和[自动确认回归](../tests/grading/services/grading-auto-confirm.test.ts)。写入中断时按[正式结果发布](domains/grading.md#正式结果发布)协调。批次处理完成与正式成绩确认分别判断，详见[批次状态和汇总](domains/batches.md)。

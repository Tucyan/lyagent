# Course Agent 工程治理四阶段实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标**　让开发者在干净环境中复现应用、验证关键流程，并能在模型或架构变化后比较结果。

**架构**　沿用教师端、学生端和本地 Workspace 的现有边界。工程检查与测试在开发工具链运行，真实模型、发布实机与用户验收分别记录。工程阶段不改变[产品里程碑](2026-08-02-course-agent-milestones.md#里程碑总览)或推进 M6。

**技术栈**　Node.js、TypeScript ESM、Fastify、SQLite、React、Vitest、Playwright、GitHub Actions。

---

## 交付顺序

先提交现有上下文重构与本计划。随后实施第一、二阶段。每项先用能复现问题的测试确认失败，做最小实现后复跑，最后按[验证指南](../../../.docs/testing.md)完成全量检查、构建与文档核对。第三、四阶段单独排期。

## 第一阶段　环境、数据和配置

- [ ] 用 `git check-ignore --no-index` 覆盖学生会话、配置事务、数据库副文件、日志及新目录。修改 `.gitignore` 保留占位文件，增加待提交文件检查，验证敏感样例被拦截且输出不含正文。
- [ ] 对齐 `release-lock.json`、`.node-version` 和 `package.json`。在 `scripts/` 增加 env:check，核对 Node、npm、SQLite ABI、MuPDF、端口与可选 DDGS。必需项失败时返回非零，缺少可选依赖时指出影响。
- [ ] 增加 dev:all，教师与学生使用隔离的开发目录、API 和页面端口。验证端口冲突、目录重叠和退出清理。保留原有单端入口。消除合成资料生成器对个人路径的依赖。
- [ ] 对照 `src/config/app-config.ts` 清理 `config.example.json`，从配置定义生成示例并验证一致性。保持旧工作区可读。核对 `src/main.ts`、学生入口和 Windows 发布脚本，验证搜索依赖缺失时不误报联网可用，解析、离线答疑仍可工作。
- [ ] 更新[开发指南](../../../.docs/development.md)与[运行指南](../../../.docs/operations-and-security.md)，记录开箱检查、隔离边界与发布能力。

## 第二阶段　代码规范与持续验证

- [ ] 配置 ESLint、TypeScript ESLint 和 Prettier。对已有代码分步接入，避免无关格式化。用非法导入、循环依赖与 CSS 样例验证 Agent、Service 以及[历史样式边界](../../../.docs/frontend.md#前端样式约定)。
- [ ] 在 `package.json` 提供 test:quick、test:integration、docs:check 和 verify。快速测试覆盖核心契约，集成覆盖临时工作区、恢复与学生端权限，完整检查保留所有 Vitest 用例。
- [ ] 在 `e2e/` 使用 Playwright 驱动真实浏览器，以隔离的临时目录和确定性替身验证批改工作台，包含关键操作、状态保存与再次进入。禁止真实密钥、学生数据和外部模型调用。
- [ ] 在 `.github/workflows/` 接入 Windows 主线与 Linux 可移植子集。用锁定依赖验证环境、规范、文档、类型、测试、构建和浏览器流程。更新[测试指南](../../../.docs/testing.md)，区分本地结果和远端 CI 证据。

## 第三阶段　可维护性和性能

- [ ] 从 `GradingPage.tsx`、`grading-session-service.ts` 和两个历史 CSS 文件开始，按业务能力逐次迁出。每次对比交互、接口和存储兼容性。
- [ ] 盘点 SQLite 建表与升级代码，用旧库、空库、重复执行和中断样本建立版本迁移回归。跨模块存储决策先查 [ADR](../../../.docs/decisions/README.md)。
- [ ] 记录双前端产物体积和加载时间，评估路由与预览按需加载。以大文件和并发解析测量事件循环延迟、内存峰值和 API 响应，再决定是否引入受控工作线程。
- [ ] 统一版本来源，关联提交、构建、数据库与 Prompt 版本，保留变更日志与[发布验收](../../../.docs/operations-and-security.md#验证-windows-发布包)证据。

## 第四阶段　AI 质量基线

- [ ] 在 `evals/` 分开管理合成或脱敏样本、执行器、指标、基线和报告。覆盖答疑、评分表、批改和跨格式解析，锁定模型配置与 Prompt 版本。
- [ ] 按[产品量化门槛](../../../plan.md#统一可量化验收门槛)建立双教师共识样本和引用核验。比较重复评分波动、自动确认误判、单份成本与 P50/P95 耗时。
- [ ] 真实调用单独启用，按版本记录失败样本与偏差。评测证据交由教师复核，保留用户确认权。

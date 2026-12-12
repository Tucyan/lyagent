# Course Agent

教师工作台在 Windows 本机运行，支持发布课程资料、带引用答疑、设计评分表、单份与批量批改、复核及导出成绩。独立学生端提供资料阅读和答疑，教师管理账号、课程访问和额度。

## 使用工作台

1. 按[发布包验证流程](.docs/operations-and-security.md#验证-windows-发布包)校验并解压，运行包内的 `start-course-agent.bat`，保持启动窗口打开。文档解析已内置。
2. 首次使用先配置主模型，再创建课程。教师确认发布后，答疑才能引用课程资料。
3. 批改前先冻结评分表。默认由教师确认结果，创建会话或批次时可选高置信度自动确认。

[教师工作台使用说明](docs/使用说明书.md)包含操作步骤和浏览器截图。[本地开发](.docs/development.md)说明如何从源码启动教师端和独立学生端。

## 参与开发

从[仓库约束](AGENTS.md)和[工程文档入口](.docs/README.md)开始，按任务定位源码与测试。查范围看[产品计划](plan.md)，查交付状态看[里程碑](docs/superpowers/plans/2026-08-02-course-agent-milestones.md)，复测看[验收记录](docs/acceptance/README.md)。

首次联调按[双端启动流程](.docs/development.md#首次安装和双端联调)准备独立数据目录。提交前参考[分层检查与浏览器回归](.docs/testing.md#本地验证)，长期改进见[四阶段工程计划](docs/superpowers/plans/2026-12-13-engineering-foundations.md)。

近期变更见[更新日志](CHANGELOG.md)。定位具体构建请核对[构建记录和发布验收](.docs/operations-and-security.md#构建追踪)。

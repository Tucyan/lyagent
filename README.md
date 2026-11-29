# Course Agent

Course Agent 的 Windows 教师工作台提供课程资料发布、带引用的答疑、评分表设计、单份和批量批改、教师复核与成绩导出。独立学生端提供课程资料阅读与答疑，由教师管理账号、课程访问和额度。

## 使用与开发

解压 Windows 发布包后运行包内的 `start-course-agent.bat`。启动器负责启动教师工作台和 Docling。首次打开工作台时先配置模型，再创建课程。资料需要教师确认发布，评分表需要教师确认冻结。批改结果默认由教师确认，也可在创建会话或批次时选择高置信度自动确认。

源码启动及独立学生端配置见[本地开发指南](.docs/development.md)。发布包校验、解压和启动验收见[运行指南](.docs/operations-and-security.md#验证-windows-发布包)。

## 文档

- [教师工作台使用说明](docs/使用说明书.md)
- [工程文档](.docs/README.md)
- [产品计划](plan.md)和[里程碑状态](docs/superpowers/plans/2026-08-02-course-agent-milestones.md)
- [验收步骤与实测证据](docs/acceptance/README.md)
- [历史文档归档](docs/archive/README.md)

# Course Agent

Course Agent 是一套在 Windows 本机运行的教师工作台。教师可以发布讲义、核查答疑引用，也可以按同一份评分表批改作业、复核评分依据并导出成绩。学生通过独立的学生端阅读获准访问的资料并提问。

[教师使用说明](docs/使用说明书.md) · [从源码启动](#从源码启动) · [工程文档](.docs/README.md) · [更新日志](CHANGELOG.md)

## 使用工作台

按 [Windows 发布包验证流程](.docs/operations-and-security.md#验证-windows-发布包)校验并解压，运行 `start-course-agent.bat`，保持启动窗口打开。首次进入时配置主模型，点击「测试连接」并保存，然后在「课程总览」新建课程。

文档在本机解析。关闭「联网搜索」后，答疑仍会调用配置的模型。使用真实作业前，请先了解[模型可见范围](.docs/operations-and-security.md#模型可见范围)。

### 用一篇讲义试答疑

1. 下载示例讲义[《食堂称重与数据记录》](docs/acceptance/2026-11-28-teacher-workbench/inputs/materials/01-食堂称重与数据记录.md)，在「课程资料库」导入 Markdown 文件。也可导入 TXT、DOCX、PPTX 或带文字层的 PDF。使用图文课件时，把图片中需要检索的要点补写进正文。
2. 核对草稿，点击「发布并生效」并确认。答疑只检索当前课程的生效版本，后续修改须重新发布。
3. 在「课程答疑」中关闭联网搜索，提问「两次称重净剩余共 4.00 kg、餐盘共 50 只，每盘平均剩余量是多少？」结果应为 **80 g/盘**。点击回答下方的引用，核对讲义中的公式和行号。[查看答疑示例](docs/使用说明书.md#课程答疑与引用核查)

### 批改作业并导出成绩

1. 参考[午餐称重作业的评分要求](docs/acceptance/2026-11-28-teacher-workbench/README.md#作业-a午餐称重记录与指标计算)，在「评分量表」中[创建并冻结评分表](docs/使用说明书.md#创建和定稿评分量表)。只做批改时，无需先发布讲义。
2. 先用[单份样例](docs/acceptance/2026-11-28-teacher-workbench/inputs/A-single/)核对分项得分和原文证据，再用[同一作业的批量样例](docs/acceptance/2026-11-28-teacher-workbench/inputs/A-batch/)试跑批次。遇到「等待教师」的作业，在批次列表回答问题后即可继续批改。
3. 默认由教师确认成绩。即使开启[高置信度自动确认](.docs/architecture.md#批改发布)，缺少扣分依据的结果仍需人工复核。批次结束后核对已确认份数，再到「成绩导出」选择「仅已确认成绩」[导出正式成绩](docs/使用说明书.md#预览与导出成绩)。

### 接入独立学生端

先在学生端初始化管理员并生成同步令牌，再到教师端「课程资料库」填写学生端地址和令牌，将已发布的资料同步过去。管理员可分配课程访问权限和答疑额度。学生端答疑需[单独配置模型](.docs/development.md#独立学生端)。对外部署前请核对[学生端安全设置](.docs/operations-and-security.md#独立学生端安全边界)，教师工作台仅供本机访问。

## 从源码启动

在 Windows 11 上准备 [Node.js 24.11.1](.node-version) 和 npm 11.x，然后在仓库根目录用 PowerShell 执行以下命令。

```powershell
npm ci
npm run env:check
npm run dev:all
```

启动后可在浏览器访问[教师端](http://127.0.0.1:5173/)或[学生端](http://127.0.0.1:5174/)，按 `Ctrl+C` 停止两端。双端开发使用独立数据目录，重启后保留数据。只启动教师端可用 `npm run dev`，其默认数据目录与双端模式不同。详见[本地开发](.docs/development.md#首次安装和双端联调)。

## 参与开发

- 阅读[仓库约束](AGENTS.md)，按[工程索引](.docs/README.md#按任务查找)定位源码和测试。提交前运行 `npm run check` 和 `npm run build`，更多检查见[测试与验收](.docs/testing.md)。
- 查阅[产品计划](plan.md)、[里程碑与用户验收](docs/superpowers/plans/2026-08-02-course-agent-milestones.md#里程碑总览)和[验收记录](docs/acceptance/README.md)，核对功能范围与交付状态。
- 了解批改质量的评估方法，参阅[系统设计复审与复现实验](docs/research/2026-12-18-system-review.md)、[批改研究](docs/research/2026-12-18-grading.md)和[后续改进计划](docs/superpowers/plans/2026-12-18-grading-milestones.md)。

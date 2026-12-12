# 单份批改验收夹具

三份学生报告由同一份规范内容生成，姓名、学号与正文均为合成数据。`rubric-v1.json` 是用户提供的冻结减分制评分表原件，哈希为 `949736269815dc30601a22a1fb1af84aee4752b11166685eb278e40becec4ae7`。

报告完整覆盖背景、成果、输入提示词、全部实现步骤、问题讨论和改进方案，但明确没有保留系统输出。预期唯一触发项为 `process_no_output`，程序计算预期总分为 `85/100`；真实模型校准允许置信度和理由措辞变化，不允许遗漏全部 16 条规则的判断。

## 使用与维护

在仓库根目录运行以下测试，直接校验已提交的合成报告与冻结评分表。

```powershell
npm test -- --run tests/single-grading-fixtures.test.ts
```

[原始生成脚本](../../../../scripts/generate_single_grading_fixtures.py)依赖 `python-docx`、`reportlab`、微软雅黑字体和本机导出的评分表。脚本会覆盖本目录文件，日常验证直接使用现有样例。需重建时先核对脚本中的 `SOURCE_RUBRIC` 与 `OUT`，在独立副本生成并比对冻结哈希。

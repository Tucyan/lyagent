# M1：课程资料库导入、发布与浏览验收

## 启动

按[本地开发](../../.docs/development.md#启动教师工作台)或[发布包指引](../../.docs/operations-and-security.md#验证-windows-发布包)启动，在网页设置中配置模型后打开「课程资料库」。复测可使用 [2026-11-28 合成讲义](2026-11-28-teacher-workbench/inputs/materials/)。

## 验收步骤

1. 创建一门测试课程。
2. 导入合成讲义文件，确认出现相应的文件与章节。
3. 等待草稿生成，确认页面自动进入“修订草稿”，左侧可搜索目录，右侧同时显示Markdown源文和实时渲染预览。
4. 修改一篇Markdown正文并保存，再重命名该文件，确认修改后的正文仍然保留；刷新页面，确认草稿可以恢复。
5. 点击“发布并启用”，确认页面自动回到“当前版本”，显示可读版本号、当前使用标记和只读资料预览。
6. 点击“创建修订”，确认新草稿标明来源版本；修改草稿期间回到“当前版本”，确认正式内容仍保持不变。
7. 发布修订，在“版本记录”中确认新旧版本都可预览，UUID只作为次要信息显示。
8. 将旧版本“切换为当前”，确认新建答疑会话使用旧版本，而已有会话保留原release记录。
9. 查看`GET /api/system/model`，确认只显示 Provider、模型和配置状态，不显示密钥。
10. 同时导入一份含 PNG 插图的 PPTX 和一份不同名的 Markdown，核对两份正文、幻灯片页码与插图。刷新草稿、发布并回看版本，确认教师预览仍可显示图片。
11. 导入[合成报告目录](../../tests/fixtures/single-grading/ai-life-report/)中的 PDF，核对第 2 页表格有四列、三行数据，前后段落完整。

## 自动化证据

- `tests/core/path-security.test.ts`：路径越界、Windows 路径形式、受控写入、reparse point。
- `tests/knowledge/knowledge-release.test.ts`：完整覆盖、不可变发布、断链拒绝、active指针、修订隔离、正文保存及结构编辑内容保留。
- `tests/knowledge/material-agent.test.ts`：Pi 假 Provider 的单工具资料规划契约。
- `tests/knowledge/material-import-api.test.ts`：课程、导入、发布版预览、修订创建、正文保存、发布和冲突响应。
- `tests/knowledge/knowledge-library-model.test.ts`：发布记录到可读`vN`标签的稳定映射。

## 开发验证记录

- 2026-08-02：使用当前`知识库原始markdown数据`在临时 Workspace 运行 DeepSeek。识别 5 个 Markdown、221 个章节，生成 17 个草稿文档；完整覆盖校验通过。临时数据已删除，未发布为正式课程版本。
- 2026-08-02：`npm run check`通过（5 个测试文件、16 项测试）；`npm run build`通过。
- 2026-08-03：知识库页面重构后`npm run check`通过（20 个测试文件、55 项测试），`npm run build`通过；浏览器验证当前版预览、恢复草稿、源文/实时预览、版本记录及760px窄屏无水平溢出，控制台无警告或错误。

## 用户结论

- 状态：accepted
- 测试人：
- 测试日期：2026-08-02
- 备注：用户确认 M1 开发与已发布版本检查完成。

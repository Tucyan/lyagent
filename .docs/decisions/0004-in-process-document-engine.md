# ADR-0004：进程内轻量文档解析引擎、原件预览与受控按页视觉渲染

- 状态：Accepted
- 日期：2026-12-03
- 取代：无

## 背景

此前系统依赖独立的 Python + PyTorch + Docling Serve 旁路进程，将 `.pdf`、`.docx`、`.pptx` 及图片作业转为 Markdown：

1. Windows 发布包需内嵌完整 Python 运行时与深度学习模型，体积达到数 GB、冷启动需数分钟；
2. Windows 中文发布路径下原生解析组件兼容性脆弱，且子进程生命周期管理复杂；
3. `.png`/`.jpg` 与 PDF 内嵌视觉信息经过 OCR 转文本后容易丢失原图或版式语境，教师在复核阶段也缺乏原件对照预览。

在保持仓库既有核心约束（Agent 不得拥有任意路径或自由 Shell 权限；所有文件读取由程序通过 `SafeFilesystem` 与 `ToolContext` 隔离）的前提下，我们需要一套轻量化、零外部守护进程、支持原生视觉的模型友好方案。

## 决策

1. **进程内轻量文档引擎替代外部 Docling Serve**：
   - 使用 `mupdf`（WASM）在 Node.js 进程内完成 PDF 逐页文本提取与按页渲染 PNG；
   - 复用 `fflate` 与受限 XML/关系解析在 Node.js 进程内完成 `.docx`、`.pptx` 文本、表格及嵌入图片提取；
   - `.png` / `.jpg` / `.jpeg` 图片作业直通受控视觉资产，不经外部 OCR；
   - 旧版二进制 `.doc` 维持明确拒绝并提示教师另存为 `.docx` 或 `.pdf`，不引入重型办公套件依赖。
2. **无自由 Shell 的受控按页视觉工具**：
   - 批改与命名 Agent 继续运行在固定工具白名单内；
   - 新增受控工具 `render_document_page(page)`，仅接收 1-based 页码，由服务端从不可变原件按需渲染 150 DPI 受控 PNG 返回，并在成功后按既有机制从下一轮起切换至可选 `models.vision`。
3. **无内置 OCR 下的降级语义**：
   - 批改场景遇到低文本密度/纯扫描 PDF 页时，生成带页码的提示占位并标记 `lowTextPages`，引导 Agent 调用 `render_document_page`；未配置 `models.vision` 时返回 `VISION_MODEL_NOT_CONFIGURED`，按既有规则诚实标为 `evidenceInsufficient` 或向教师提问；
   - 课程资料库导入纯扫描无文本层 PDF 时直接返回明确提示，不生成空讲义。
4. **教师端原件保真预览与瘦身发布**：
   - 批改复核左侧保留基于规范化 Markdown 的「批注对照」视图（维持行号跳转与引文校验事实来源），并新增「原件预览」标签（PDF 安全内嵌预览、DOCX 由 `docx-preview` 渲染、图片直接预览）；
   - Windows 发布包移除 Python 与 Docling 模型，收敛为单一轻量纯 Node 发布包。

## 影响

- **安装包与启动**：Windows 发布包体积降至约百 MB 级，移除 `runtime/python`、Docling 模型缓存与独立转换端口监督，应用秒级就绪。
- **兼容性**：保留 `DocumentConversionClient` 接口与 `workspace/config/app.json` 中历史 `converter` 字段的只读解析；历史批改结果 JSON 与 `summary.csv` 完全兼容。
- **能力边界**：扫描版 PDF 与图片作业的深度内容理解依赖 `models.vision`（或原生支持视觉输入的 `models.primary`）。

## 重新评估条件

- 若未来需要支持离线无视觉模型环境下批量解析纯扫描手写试卷，可评估独立轻量化 OCR 插件作为可选扩展，而不回退为默认全量捆绑 Python/PyTorch。

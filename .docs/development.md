# 本地开发

## 目录速查

服务端在 `src/`，教师和学生前端分别在 `web/` 与 `web-student/`。从[工程索引](README.md#按任务查找)按业务查源码，按[测试目录](testing.md#测试组织与复用)选择回归范围。优先通过 [npm 命令](../package.json)运行工具，直接调用脚本时从仓库根目录执行。

| 脚本目录 | 用途 |
|---|---|
| [dev](../scripts/dev/) | 环境预检、双端联调、配置示例 |
| [checks](../scripts/checks/) | Git 索引保护、模块依赖与样式检查 |
| [build](../scripts/build/) | 清理过期编译文件、生成构建记录 |
| [release](../scripts/release/) | Windows 发布包构建和校验 |
| [fixtures](../scripts/fixtures/) | 生成合成验收输入 |
| [acceptance](../scripts/acceptance/) | 批改与界面验收服务、性能测量 |
| [legacy](../scripts/legacy/) | 复现 2026 年 10 月试用流程。当前发布使用[发布验收流程](operations-and-security.md#验证-windows-发布包) |

`scripts/` 顶层保留 npm 的 Node 启动器和运行时调用的 DDGS 脚本。构建输出放在 `dist/`，发布包放在 `release/`，临时实验放在 `tmp/`。工作区、备份和已登记的 Git 工作树可能包含独有数据，清理构建输出时应分开处理。

## 环境

教师端使用 Windows 11、PowerShell、[.node-version](../.node-version) 指定的 Node.js 24.11.1 和 npm 11.x。以下命令均在仓库根目录执行。发布包的运行时与校验值以 [release-lock.json](../release-lock.json) 为准。

遇到 `ERR_DLOPEN_FAILED` 或 `NODE_MODULE_VERSION` 时先运行 `node -p "process.version + ' ABI ' + process.versions.modules"`，比对报错中模块编译使用的 ABI。已有匹配的 Node 可执行文件时，可在当前 PowerShell 将其目录放到 `PATH` 前面，确保 npm 和子进程使用同一版本。否则先关闭占用原生模块的进程，再在目标 Node 版本下运行 `npm rebuild better-sqlite3`。本地生成的二进制文件不提交。

## 首次安装和双端联调

```powershell
npm ci
npm run env:check
npm run dev:all
```

[环境检查](../scripts/dev/env-check.ts)核对 Node、npm、SQLite 内存查询、MuPDF WASM、目录隔离和端口可用性。任一必需项失败会以非零状态退出。它还用默认 Python 检查可选搜索依赖。若 npm 脚本找到了上级目录 `node_modules/.bin` 中的另一个 Node，请先排除该版本干扰再安装原生模块。测试与开发入口通过[启动脚本](../scripts/node.mjs)沿用启动 npm 的 Node。

[双端入口](../scripts/dev/dev-all.ts)只绑定本机环回地址。默认数据根为 `%LOCALAPPDATA%\CourseAgent\dev`，未设 `LOCALAPPDATA` 时使用 `~/.local/share/CourseAgent/dev`。开发数据跨重启保留。

| 端 | 页面 | API | 默认子目录 | 自定义目录 |
|---|---|---|---|---|
| 教师 | <http://127.0.0.1:5173/> | 3010 | `teacher` | `COURSE_AGENT_WORKSPACE` |
| 学生 | <http://127.0.0.1:5174/> | 3011 | `student` | `STUDENT_WORKSPACE_ROOT` |

两个目录都必须在仓库外，彼此及与仓库不能相互包含。勿指向正式数据。四个端口不能重复，冲突时先按下文的单端环境变量换端口，再复跑检查。`dev:all` 按子进程角色隔离环境变量（`buildRoleEnv`），教师端与 Vite 子进程不会继承 `STUDENT_*` 配置或密钥，学生端不继承 `COURSE_AGENT_*` 与 `PORT`。Ctrl+C 退出双端。教师请求重启时只重启教师 API，其余进程异常退出会停止整组。

例如默认页面端口被占用时，可以只在当前 PowerShell 会话指定其他端口。以下示例会让两个页面分别使用 15373 和 15374，API 端口保持不变。

```powershell
$env:COURSE_AGENT_WEB_PORT = '15373'
$env:STUDENT_WEB_PORT = '15374'
npm run env:check
npm run dev:all
```

[默认配置示例](../config.example.json)从[配置定义](../src/config/app-config.ts)的空输入生成。修改默认值后运行 `npm run config:generate`，用 `npm run config:check` 核对。旧工作区的 `mineru` 和 `converter.baseUrl` 仍可读。示例不读取工作区或密钥。

## 启动教师工作台

```powershell
npm run dev
```

默认访问 <http://127.0.0.1:5173/>。教师 API 依序读取 `PORT`、`COURSE_AGENT_API_PORT`，缺省为 `3010`。端口必须是 1–65535 的纯十进制整数。Vite 端口由 `COURSE_AGENT_WEB_PORT` 设置。开发 API 受监督运行，保存模型配置后重启 API，Vite 保持运行。

运行构建产物时先执行 `npm run build`，再执行 `npm start`，打开 API 端口的首页。普通 `npm start` 启动后，保存模型配置需要手动重启进程。Windows 发布包使用 `start-course-agent.bat`。构建与验收见[运行与安全](operations-and-security.md#验证-windows-发布包)。

单独启动教师端时，源码模式默认使用仓库下的 `workspace/`。Windows 发布默认使用 `%LOCALAPPDATA%\CourseAgent\workspace`。教师端可用 `COURSE_AGENT_WORKSPACE` 指定其他根目录。首次访问按设置页完成模型配置。

### 联网搜索

使用 DDGS 搜索时，在运行服务的 Python 环境中安装[依赖](../requirements.txt)。仅做文档解析无需 Python。教师端的 `webSearch.enabled` 默认开启，具体提问是否联网还取决于页面选择。

```powershell
python -m pip install -r requirements.txt
```

[DDGS 运行器](../src/services/ddgs-process-runner.ts)调用 [Python 脚本](../scripts/ddgs_search.py)，默认命令为 `python`。源码运行时可用 `webSearch.pythonCommand` 指定解释器。当前 [Windows 打包脚本](../scripts/release/build-release.ps1)没有复制 `scripts/ddgs_search.py`，也没有捆绑 Python。按此脚本生成的包无法独立运行 DDGS。服务启动时先检查脚本和依赖能否导入，不发送搜索请求。关闭搜索、缺少依赖或探测失败时，两端显示「联网不可用」，仍可解析文档和基于课程资料答疑。补齐依赖后重启对应 API。探测成功不保证外网可达。

## 文档格式支持

| 入口 | 支持的主文件 | 边界 |
|---|---|---|
| [课程资料导入](../src/api/server.ts) | `.md`、`.markdown`、`.txt`、`.docx`、`.pptx`、`.pdf` | 纯扫描无文本层 PDF 需先转为带文本层的 PDF 或 Markdown。PPTX 按页提取正文，插图见[教师预览](domains/knowledge.md#草稿编辑) |
| [作业报告](../src/services/grading-session-service.ts) | `.md`、`.txt`、`.docx`、`.pdf`、`.pptx`、`.png`、`.jpg`、`.jpeg` | 仅 `.md` 可附本地图片目录。图片保留原件，低文本密度 PDF 页可用视觉工具按页读取 |

旧式二进制 `.doc` 需另存为 DOCX 或 PDF。[进程内解析客户端](../src/services/local-conversion-client.ts)使用 MuPDF WASM 和 fflate，不单独启动转换服务。`GET /api/system/runtime` 的 `converter` 在正常教师入口应显示 `provider=local`、`device=in-process`、`status=ready`。运行时就绪不能证明具体文件可解析，还需用样例核对正文和预览。

[PDF 解析](../src/services/local-document-parsers.ts)仅将连续至少三行、每行一个文本块、列数及位置稳定的单行单元格转换为 Markdown 表格，首行作为表头。布局不明确时保留原文。低文本页判定仍按原始非空白字符计数。

## 独立学生端

在同一仓库运行时，单独启动的学生端和教师端默认都使用 `workspace/` 和 API 端口 `3010`。需并行开发时，在另一个 PowerShell 窗口按下例为学生端指定独立的 Workspace 和 API 端口。学生前端默认端口 `5174`。Vite 使用 `STUDENT_PORT` 代理 API，用 `STUDENT_WEB_PORT` 调整页面端口。

```powershell
$env:STUDENT_WORKSPACE_ROOT = Join-Path $env:LOCALAPPDATA 'CourseAgent\student-dev-workspace'
$env:STUDENT_PORT = '3011'
npm run dev:student
```

打开 <http://127.0.0.1:5174/>。空工作区首次运行通过页面初始化教师管理员。也可通过 `STUDENT_BOOTSTRAP_ADMIN_USERNAME` 和 `STUDENT_BOOTSTRAP_ADMIN_PASSWORD` 成对引导初始账户。配齐 `STUDENT_MODEL_PROVIDER`、`STUDENT_MODEL_ID`、`STUDENT_MODEL_BASE_URL`、`STUDENT_MODEL_API_KEY` 后可使用模型答疑。关闭联网搜索可设置 `STUDENT_WEB_SEARCH_ENABLED=false`。部署前执行 `npm run build`，用 `npm run start:student` 在学生 API 端口服务 `dist/web-student/`。生产来源、反向代理与同步要求见[运行与安全](operations-and-security.md#独立学生端安全边界)。配置的默认值和范围以[学生端配置](../src/student/config.ts)为准。

## 配置与密钥

教师端非敏感配置见 [config.example.json](../config.example.json) 和[配置解析](../src/config/app-config.ts)。`models.primary` 与可选 `models.vision` 由网页设置管理。[教师启动入口](../src/main.ts)使用 `converter` 的轮询、超时和重试配置，兼容保留的 `baseUrl` 不决定解析引擎。访问限制和凭据迁移见[运行与安全](operations-and-security.md#密钥和敏感数据)。

新增配置时同步更新 Schema、非敏感示例及测试。业务 Workspace、学生作业、正式结果、会话、数据库、日志和凭据均不得提交。使用仓库外的路径保存学生 Workspace，或在本地 Git 忽略规则中明确排除。

## TypeScript 约定

- 使用严格类型和ESM；本地模块导入保留`.js`后缀。
- 外部输入先通过Zod或等价Schema解析，不能使用类型断言代替运行时校验。
- 构造函数注入模型、时间、文件和外部Provider，测试不得依赖真实凭据。
- 一个文件承担一个清晰职责；跨层共享类型放在`src/schemas/`。
- 错误使用具体类型，调用方只能捕获自己能够处理的错误。

## 修改与排查

1. 按[任务索引](README.md#按任务查找)选择最小回归测试，先复现。跨层变更先确认[依赖方向](architecture.md#依赖方向)。
2. 定义输入输出契约，在 Service 实现确定性规则，Tool、Agent 与 API 做适配。页面变更另看[前端开发](frontend.md)。
3. 用[测试与验收](testing.md#本地验证)复跑定向测试和完整检查。同步更新对应文档。
4. 排障依次检查运行环境、配置、Workspace 根目录、逻辑 ID、任务状态和哈希，再查外部模型或搜索服务。[故障排查](operations-and-security.md#故障排查)列出常见症状。

BAT使用UTF-8无BOM与CRLF换行（`.gitattributes`约束checkout）；不要混用LF。Windows回归测试会实际执行带中文和空格路径的BAT失败分支，检查恢复提示及原退出码，避免中文行被cmd误解析为命令。

排查过程中不得把学生正文、密钥或完整外部回调复制进Issue、日志或测试fixture。

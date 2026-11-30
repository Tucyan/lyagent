# 本地开发

## 环境

教师端开发使用 Windows 11、PowerShell、Node.js 24.x 和 npm。发布运行时以 [release-lock.json](../release-lock.json) 为准。默认启用 DDGS 联网搜索，需要可运行 `requirements.txt` 的 Python。需要转换 PDF、DOCX、PPTX 或图片时另准备 Docling Serve。

遇到 `ERR_DLOPEN_FAILED` 或 `NODE_MODULE_VERSION` 时先运行 `node -p "process.version + ' ABI ' + process.versions.modules"`，比对报错中模块编译使用的 ABI。已有匹配的 Node 可执行文件时，可在当前 PowerShell 将其目录放到 `PATH` 前面，确保 npm 和子进程使用同一版本。否则先关闭占用原生模块的进程，再在目标 Node 版本下运行 `npm rebuild better-sqlite3`。本地生成的二进制文件不提交。

## 启动教师工作台

在仓库根目录安装锁定依赖。使用联网搜索时安装 Python 依赖。

```powershell
npm ci
python -m pip install -r requirements.txt
npm run dev
```

默认访问 <http://127.0.0.1:5173/>。教师 API 依序读取 `PORT`、`COURSE_AGENT_API_PORT`，缺省为 `3010`。端口必须是 1–65535 的纯十进制整数。Vite 端口由 `COURSE_AGENT_WEB_PORT` 设置。开发 API 受监督运行，保存模型配置后重启 API，Vite 保持运行。

运行构建产物时先执行 `npm run build`，再执行 `npm start`，打开 API 端口的首页。普通 `npm start` 启动后，保存模型配置需要手动重启进程。Windows 发布包使用 `start-course-agent.bat`。构建与验收见[运行与安全](operations-and-security.md#验证-windows-发布包)。

源码模式默认使用仓库下的 `workspace/`。Windows 发布默认使用 `%LOCALAPPDATA%\CourseAgent\workspace`。教师端可用 `COURSE_AGENT_WORKSPACE` 指定其他根目录。首次访问按设置页完成模型配置。

### 开发模式的 Docling

在独立终端使用已安装 Docling Serve 的 Python 启动转换器。

```powershell
$env:UVICORN_HOST = '127.0.0.1'
$env:UVICORN_PORT = '5001'
python -m docling_serve run
```

另开终端执行 `Invoke-RestMethod http://127.0.0.1:5001/ready` 检查就绪。`converter.baseUrl` 只允许环回 HTTP，默认端口 `5001`。Markdown 和 TXT 直接处理，旧式 DOC 须先转成支持的格式。

### 独立学生端

在同一仓库运行时，源码模式的学生端和教师端默认都使用 `workspace/` 和 API 端口 `3010`。需并行开发时，按下例为学生端指定独立的 Workspace 和 API 端口。学生前端默认端口 `5174`。Vite 使用 `STUDENT_PORT` 代理 API，用 `STUDENT_WEB_PORT` 调整页面端口。

```powershell
$env:STUDENT_WORKSPACE_ROOT = Join-Path $env:LOCALAPPDATA 'CourseAgent\student-dev-workspace'
$env:STUDENT_PORT = '3011'
npm run dev:student
```

打开 <http://127.0.0.1:5174/>。空工作区首次运行通过页面初始化教师管理员。也可通过 `STUDENT_BOOTSTRAP_ADMIN_USERNAME` 和 `STUDENT_BOOTSTRAP_ADMIN_PASSWORD` 成对引导初始账户。配齐 `STUDENT_MODEL_PROVIDER`、`STUDENT_MODEL_ID`、`STUDENT_MODEL_BASE_URL`、`STUDENT_MODEL_API_KEY` 后可使用模型答疑。关闭联网搜索可设置 `STUDENT_WEB_SEARCH_ENABLED=false`。部署前执行 `npm run build`，用 `npm run start:student` 在学生 API 端口服务 `dist/web-student/`。生产来源、反向代理与同步要求见[运行与安全](operations-and-security.md#独立学生端安全边界)。配置的默认值和范围以[学生端配置](../src/student/config.ts)为准。

## 常用检查与目录

- `npm run typecheck` 检查服务端、两套前端及测试。`npm test -- --run` 运行一次 Vitest，`npm run check` 依次运行前述两项。
- `npm run build` 生成 `dist/src/`、`dist/web/` 和 `dist/web-student/`。
- `src/api/` 和 `web/` 是教师端入口。`src/student/` 和 `web-student/` 是学生端入口。
- `src/agents/`、`src/tools/`、`src/services/` 和 `src/schemas/` 提供业务逻辑及契约。`src/launcher/` 支持 Windows 启动器。查看[架构与调用路径](architecture.md#组件与调用路径)及[测试与验收](testing.md)。

## TypeScript约定

- 使用严格类型和ESM；本地模块导入保留`.js`后缀。
- 外部输入先通过Zod或等价Schema解析，不能使用类型断言代替运行时校验。
- 构造函数注入模型、时间、文件和外部Provider，测试不得依赖真实凭据。
- 一个文件承担一个清晰职责；跨层共享类型放在`src/schemas/`。
- 错误使用具体类型，调用方只能捕获自己能够处理的错误。

## 添加功能的顺序

1. 确认任务涉及的架构和领域文档；
2. 写能够重现需求或缺陷的失败测试；
3. 定义或更新输入输出Schema；
4. 在Service实现最小确定性逻辑；
5. 用Tool、Agent、API或Channel进行薄适配；
6. 运行定向测试，再运行`npm run check`和`npm run build`；
7. 同步更新受影响文档。

## 配置与密钥

教师端非敏感字段见 [config.example.json](../config.example.json) 与[配置 Schema](../src/config/app-config.ts)。模型端点使用 `models.primary` 和可选 `models.vision`，联网搜索使用 `webSearch`，转换器使用 `converter`。教师端网页设置处理凭据存储和配置迁移。密钥与 Provider 协议规则见[运行与安全](operations-and-security.md#密钥和敏感数据)及[架构](architecture.md#不可破坏的架构约束)。

新增配置时同步更新 Schema、非敏感示例及测试。业务 Workspace、学生作业、正式结果、会话、数据库、日志和凭据均不得提交。使用仓库外的路径保存学生 Workspace，或在本地 Git 忽略规则中明确排除。

## Web 路由

教师工作台桌面端侧栏展开宽度为 184 px，收起后为 64 px。首次载入工作台时优先使用浏览器中保存的侧栏偏好，没有偏好时采用入口页面的默认状态。工作台内切换页面会保留当前状态，手动展开或收起会保存偏好。课程选择器在侧栏中单行显示，过长的名称以省略号显示，打开列表可查看完整课程名。

单份批改处于 `waiting_for_teacher` 时，问题选项与“回答并继续批改”会将教师回答明确提交为继续批改的请求，避免被模型当作普通只读咨询。其他状态的对话保持原消息语义。

仅当前待教师回答且没有运行中的任务时，最后一条提问显示可操作选项；历史选项显示只读记录。打开新建会话表单时，右侧预览显示创建提示并禁用预览切换，创建完成后再显示新报告。

批改会话详情API同时返回该会话绑定的冻结评分表，单份与批次复核页据此显示评分项目名称；评分结果的内部ID与事实数据不变。已确认成绩显示只读复核记录，改分通过结果修订入口进行。历史 `CONVERSION_WARNING` 原因包含所有评分注意事项，界面显示具体说明，不据此断言文档转换失败。

单份与批次复核页和单份成绩的 Markdown 导出均区分当前评分理由和评分草稿分析。结构化分析依据是供查阅的草稿记录，人工修订后的分值和理由以当前评分项为准。

- `/`：教师工作台，读取 `GET /api/dashboard`；课程卡片展示讲义、答疑、评分标准、批改份数及可点击的「待复核」待办入口，并提供重命名、归档/恢复与空闲删除菜单，流程区串联至「3. 成绩导出」。
- `/knowledge`：课程资料库；可用 `?course=<courseId>` 直接选中课程，支持拖拽导入与在线新建 Markdown 文档，草稿行菜单支持重命名、移动和删除（至少保留 1 份）。
- `/qa`：课程答疑；可用 `?course=<courseId>&session=<sessionId>` 打开上下文，顶部展示教师调试预览与当前资料版本，默认关闭联网搜索，侧栏最近对话标题支持最多两行显示，右侧分栏抽屉渲染引用原文。
- `/rubrics`：评分标准设计；侧栏展示已定稿版本徽章，无草稿定稿浏览态自动扩展预览分栏初始宽度（同时保持 28%–72% 自由拖拽调整）且避免重复修订按钮；评分说明摘要常驻展开，分档细则通过卡片右上角图标按钮平滑展开/收起（全屏预览下采用双栏网格展示），展开时卡片标题栏随预览滚动零边距吸顶固定且不强制回跳滚动条；人工编辑在总分不匹配时拦截保存并在取消修改时清理校验错误。
- `/grading`：单份批改；优先默认选中已有已确认或已批改记录的冻结评分标准，提供带批改统计的可搜索评分标准选择器、带状态计数的紧凑去重会话列表、原始报告下载入口与快捷跳转 `/grading/exports`，已确认卡片保留 `JSON / Markdown` 一键导出并锁定草稿修改。
- `/grading/batches`：批量批改；侧栏默认显示课程下全部标准的批次历史（支持「全部标准 / 当前标准」切换与检索）并实时同步已确认计数，结果列表支持多选并批量确认无需复核的成绩，控制栏保留「导出成绩」入口自动跳转至 `/grading/exports`。
- `/grading/batches/review`：复核工作台，通过 `batch` 和 `session` 参数定位批次和学生。
- `/grading/exports`：独立成绩导出两栏工作视图；使用可搜索批次/标准选择器，支持按批改批次、按评分标准、按学生（多标准自动汇总并可展开明细、满分不统一时切换得分率统计）预览统计并下载 CSV；仅当通过 `from=grading` 或 `from=batch` 入口进入时显示对应的快捷返回入口。

主模型未配置时访问正常工作台会转到`/setup`，核心API返回`SETUP_REQUIRED`；`/settings/models`复用同一设置表单。模型配置状态仅来自 `/api/system/model` 或`/api/system/models`的安全摘要。修改前端路由时，同时更新 `src/api/web-assets.ts` 的直接访问入口和对应测试。

## 排查顺序

1. 运行失败的最小测试；
2. 检查Node/npm版本和原生模块ABI；
3. 检查`workspace/config/app.json`与环境变量；
4. 检查逻辑ID到Workspace路径的解析；
5. 检查job状态、租约和结果哈希；
6. 最后检查模型或外部Channel。

Windows启动器依次说明模型准备、转换器加载和网页服务启动；等待健康就绪期间每约30秒给出已等待时间及勿重复启动提示。BAT失败时保留窗口，便于读取恢复建议；正常使用期间也需保持窗口运行。

BAT使用UTF-8无BOM与CRLF换行（`.gitattributes`约束checkout）；不要混用LF。Windows回归测试会实际执行带中文和空格路径的BAT失败分支，检查恢复提示及原退出码，避免中文行被cmd误解析为命令。

排查过程中不得把学生正文、密钥或完整外部回调复制进Issue、日志或测试fixture。

单份批改详情返回 `owningBatchId` 表示会话被批量任务管理（区别于提交存储使用的 `batchId`）。此时单份页面展示批次Review入口，不提供发送、直接启动或教师选项；回答批次问题需在批量工作台处理。独立会话的输入框使用Enter换行、Ctrl+Enter（Mac为Cmd+Enter）发送；输入法选词期间不触发快捷发送。

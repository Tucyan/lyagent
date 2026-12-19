# 测试与验收

## 本地验证

按[任务索引](README.md#按任务查找)选择能复现问题的最小测试。先确认它因预期行为缺失而失败，再实现、复跑，并检查下游影响。以下命令在仓库根目录执行。

```powershell
npm test -- --run tests/knowledge/knowledge-release.test.ts
```

上例只跑知识发布。可把测试文件替换为下表中的路径，或一次指定多个文件。按改动范围选择以下入口。

| 命令 | 检查范围 |
|---|---|
| `npm run test:quick` | 核心、配置、评分表、计分、路径和工程脚本契约 |
| `npm run test:integration` | 知识发布、答疑、批改、恢复、批量验收、学生鉴权、额度与同步 |
| `npm run docs:check` | [文档检查](#文档检查) |
| `npm run lint` | ESLint 和 [架构检查](architecture.md#依赖方向)，含两端 CSS |
| `npm run format:check` | Prettier 渐进检查目录与已拆分模块（工具脚本、评测、端到端/工程/行为测试、新拆分服务、Hooks/页面及现代样式），范围见 [package.json](../package.json) |
| `npm run eval:offline` | [AI 质量基线](#ai-质量基线)的确定性回放 |
| `npm run verify` | 环境、完整检查、构建、浏览器回归和离线评测，任一失败即停止 |

每次交付至少运行以下两条命令，分别核对退出码。

```powershell
npm run check
npm run build
```

[完整检查](../package.json)依次执行 [Git 索引检查](operations-and-security.md#提交前保护)、配置示例比对、格式、静态规则、TypeScript 检查和全量 Vitest。构建另生成 `dist/src/`、`dist/web/` 和 `dist/web-student/`。Windows 的 [Vitest 配置](../vitest.config.ts)限制最多两个 worker，避免 SQLite、磁盘和 DPAPI 子进程争用。原生模块加载失败先排查 [Node ABI](development.md#环境)。

## 测试组织与复用

在 `tests/` 下按业务归类。新用例放在对应子目录，文件名保留业务含义，方便按关键词运行。跨页面的通用交互放在 `ui/`，业务页面与对应服务放在同一领域。浏览器流程单独放在 [e2e](../e2e/)。

| 回归范围 | 目录 |
|---|---|
| 基础能力、配置与模型、工程工具 | [core](../tests/core/) · [config](../tests/config/) · [engineering](../tests/engineering/) |
| 资料、答疑、文档解析 | [knowledge](../tests/knowledge/) · [qa](../tests/qa/) · [documents](../tests/documents/) |
| 评分表、学生端、通用界面 | [rubric](../tests/rubric/) · [student](../tests/student/) · [ui](../tests/ui/) |
| 批改接口、服务、页面 | [grading/api](../tests/grading/api/) · [grading/services](../tests/grading/services/) · [grading/ui](../tests/grading/ui/) |

批改 API 按[会话与批改](../tests/grading/api/grading-api.test.ts)、[上传边界](../tests/grading/api/grading-api-uploads.test.ts)、[批量操作](../tests/grading/api/grading-api-batches.test.ts)和[评分表删除](../tests/grading/api/grading-api-rubric-deletion.test.ts)拆分。运行 `npm test -- --run tests/grading/api/` 可覆盖整组，`npm run test:integration` 也包含这四个文件。

- 同一行为有多组输入时，优先用 `it.each`，把场景差异和预期结果留在用例里。单文件专用的准备函数就近放置，多文件重复的初始化和清理放在 `tests/support/`。
- 顺序执行的套件可在顶层调用 [useTempDirs](../tests/support/workspace.ts)。每个用例单独创建目录，先关闭 SQLite 等资源，再由钩子清理目录。[批改 API 的 setup](../tests/support/grading-api.ts)负责关闭它创建的服务。测试重启恢复时，仍需在重新打开前显式关服。
- 服务测试可用 [freezeDeductiveRubric](../tests/support/rubric.ts)创建单条扣分规则的冻结版本。验证规则本身时，直接写出待测规则。
- React 页面测试使用 [useTestPage](../tests/support/react-page.tsx)管理挂载和清理。在 `act` 中调用 `page.render`，用 `page.container` 查询页面。需要验证卸载与再次挂载时，可在用例中自行管理根节点。

`npm run typecheck` 通过[服务端配置](../tsconfig.json)和[页面测试配置](../tsconfig.tests.json)检查测试代码。`npm run build:server` 使用[独立构建配置](../tsconfig.build.json)，只以 `src/` 下的 TypeScript 文件为入口。增量构建不会移除旧版本遗留的 `dist/tests/`。

## 浏览器与持续集成

运行 `npm run verify` 前先停止占用[开发端口](development.md#首次安装和双端联调)的服务，或临时改用空闲端口。首次使用可运行 `npx playwright install chromium`。本机 Windows 没有 Playwright Chromium 时会尝试已安装的 Chrome 或 Edge。单独复跑 `npm run test:e2e` 前先运行 `npm run build` 更新前端产物。

[真实浏览器测试](../e2e/batch-grading.spec.ts)在临时工作区启动环回服务，只允许页面访问该来源。用合成作业和固定批改结果检查上传、刷新恢复、批改、复核改分、再次进入、确认和 CSV 下载，验证未确认成绩不会导出。[评分表布局回归](../e2e/rubric-layout.spec.ts)在 1024、1366 和 1440 像素宽度下检查导入长文件名前后页面是否出现横向滚动，在窄屏预览时核对删除按钮与会话链接互不遮挡，并验证全屏预览占满视口、细则展开收起且无横向溢出。失败跟踪文件留在本地 `test-results/`，勿加入仓库。

[GitHub Actions](../.github/workflows/verify.yml)在 push 和 pull request 后使用锁定 Node 与 `npm ci`。Windows 安装 Chromium 后执行 `npm run verify`。Linux 执行环境、索引、配置示例、格式、静态与架构、类型、快速、文档、集成及离线 AI 评测检查。两条任务均关闭真实模型调用。远端结果以对应提交的运行记录为准，本地测试不代替 Windows 发布包实机验证或用户验收。

## 性能测量

先执行 `npm run build`，再执行 `npm run benchmark`。使用与[浏览器测试](#浏览器与持续集成)相同的 Chromium 选择策略。[测量脚本](../scripts/acceptance/benchmark.mjs)只使用临时 Workspace、合成 DOCX 和本机服务。

- 入口测试用固定的设置和登录响应，分别新建 3 个独立浏览器上下文，报告首个输入框可见时的页面时钟、实际加载 JS 字节和产物 JS/CSS 总量。比较中位数时保留原始值。
- 解析测试先预热健康接口，发起一次 HTTP 请求，随即提交 1 份或 4 份合成报告。记录整组解析耗时、并发请求耗时、事件循环最大延迟和进程累计 RSS 峰值。大文件按实际解析器执行，结果不能外推至所有格式。

性能数据受硬件和后台负载影响，按同机、同版本浏览器和相同输入比较。[第三阶段记录](../docs/acceptance/2026-12-13-engineering.md)给出本次数据和取舍。

## 文档检查

```powershell
npm run docs:check
```

[文档回归](../tests/engineering/documentation.test.ts)随完整检查运行。扫描根入口、工程页、说明书、计划、验收记录、归档及测试资料 README，跳过验收输入和样例正文。检查本地链接、图片、Markdown 标题锚点、围栏闭合，以及工程页能否从工程入口到达。当前示例另查 JSON 语法、`npm run` 脚本名和个人目录路径。历史报告保留当时的命令。

自动检查不执行文档代码，也不验证外部网址。人工核对 PowerShell、SQL 等示例的语法和上下文，确认命令适用当前入口、示例不含凭据、截图版本有标注。改标题或迁移文档后同时检查入站链接。

## 测试分层与数据

- 单元测试校验 Schema、状态转换、计分与路径规则。服务集成使用临时 Workspace、临时 SQLite 和本地文件，覆盖发布、重启与恢复。
- Agent 契约使用确定性模型替身，验证可见工具、输入范围和终止条件。API 测试用构造请求覆盖鉴权、错误映射和流式行为。普通测试不依赖真实密钥、公网或外部转换服务。
- 页面测试区分纯状态模型、DOM 交互和构建产物直达。请求竞态用可控延迟复现。真实浏览器和发布包验证单独记录环境与证据。
- 资料使用合成或脱敏数据，附 README 说明输入、预期与用途。固定时间、排序、随机 ID 和模型输出。修复缺陷时增加最小回归样例。见[答疑资料](../tests/fixtures/course-qa/README.md)、[单份黄金样例](../tests/fixtures/single-grading/ai-life-report/README.md)和[批量生成器用法](../tests/fixtures/batch-grading/README.md)。

## 按风险选择回归

下表是测试入口。精确断言保留在用例中。涉及多层的改动要覆盖写入、读取和失败后的再次进入。

### 运行边界

| 修改点 | 要验证的失败情形 | 代表测试 |
|---|---|---|
| Workspace | 穿越、绝对路径、UNC、设备路径、ADS、大小写、symlink/junction、真实路径越界、打开后路径被替换 | [路径](../tests/core/path-security.test.ts) · [句柄](../tests/core/safe-filesystem-realpath.test.ts) |
| 接口与凭据 | 非环回 Host/Origin、CSRF、未完成设置、响应泄密、主视觉凭据共用与删除、保存中断回滚 | [来源](../tests/core/api-host-origin-security.test.ts) · [设置](../tests/config/system-model-api.test.ts) · [事务](../tests/config/model-config-transaction.test.ts) |
| 网页读取 | 解析与连接地址不一致、特殊地址、重定向绕过、慢 DNS、异常响应、流式超限、TLS 主机名校验 | [抓取](../tests/qa/safe-web-fetcher.test.ts) · [HTTPS](../tests/qa/pinned-https-request.test.ts) |
| 模型与工具 | 多轮和备用 Agent 预算累计、超时、取消与迟到写入、视觉切换时机、下次运行重置、失败不降级 | [预算](../tests/core/agent-execution-budget.test.ts) · [批改 Agent](../tests/grading/services/assignment-grader-agent.test.ts) |
| 启动与发布 | 端口争用、伪造实例、退出码 42、异常重启、中文路径与空格、WASM 加载 | [监督](../tests/engineering/launcher.test.ts) · [启动入口](../tests/engineering/launcher-entry.test.ts) · [发布构建](../tests/engineering/release-build.test.ts) |

Windows 链接样例无法创建时只跳过对应场景，记录错误码和原因。路径测试不能排除[本地并发替换父目录的风险](operations-and-security.md#文件安全)。TLS 测试证书和私钥在测试进程内临时生成，禁止落入仓库或普通临时文件。

### 课程、答疑与学生端

| 修改点 | 关键回归 | 代表测试 |
|---|---|---|
| 资料与版本 | 重排保留已编辑正文、冲突、断链与缺图、候选复用、指针切换前后中断、回滚、旧索引缓存与逐篇哈希 | [导入](../tests/knowledge/material-import-api.test.ts) · [发布](../tests/knowledge/knowledge-release.test.ts) · [搜索](../tests/knowledge/knowledge-search.test.ts) |
| 课程答疑 | 隔离草稿与其他课程、引用已读行、资料不足、网页取证、切换版本、流断开与显式停止、过程脱敏 | [答疑](../tests/qa/course-qa.test.ts) · [API](../tests/qa/course-qa-api.test.ts) · [网页证据](../tests/qa/web-evidence-service.test.ts) |
| 会话 | 并发追加、重命名与删除、自动标题不覆盖手工标题、旧引用与迟到预览 | [会话](../tests/qa/session-service.test.ts) · [标题](../tests/qa/course-qa-auto-rename.test.ts) · [页面](../tests/qa/course-qa-page-turn.test.tsx) |
| 学生身份与额度 | 未授权访问、并发预占、取消与退款、版本变化先于扣额、旧引用回滚仍不可读 | [账号](../tests/student/student-auth-and-accounts.test.ts) · [额度](../tests/student/student-quota-and-qa.test.ts) |
| 同步 | 解析前鉴权、并发限额、中断释放、ZIP 条目与字节限制、重复版本校验、同 ID 冲突、切换失败保留旧版本 | [路由](../tests/student/student-sync-routes.test.ts) · [知识同步](../tests/student/student-knowledge-sync.test.ts) |

### 评分表、单份与批量批改

| 修改点 | 关键回归 | 代表测试 |
|---|---|---|
| 评分表设计 | 来源、制度锁定、咨询不写草稿、工具隔离、流式脱敏、版本冲突、冻结恢复、受引用时拒删 | [Agent](../tests/rubric/rubric-agent.test.ts) · [API](../tests/rubric/rubric-api.test.ts) · [版本](../tests/rubric/rubric-versioning.test.ts) |
| 计分与编辑 | 新旧格式、区间步长、档位、按次奖惩、互斥、封顶、置信度、证据和实时试算 | [Schema](../tests/rubric/rubric-schema.test.ts) · [评分](../tests/grading/services/grading-result.test.ts) · [编辑](../tests/grading/ui/decision-editor.test.tsx) |
| 上传与转换 | 流式附件累计和边界、伪造格式、远程引用、扫描页与原件预览、丢失任务重提、终态错误和删除保护 | [限额](../tests/grading/services/multipart-upload-budget.test.ts) · [解析](../tests/documents/local-conversion-client.test.ts) · [重试](../tests/documents/submission-conversion.test.ts) · [预览](../tests/documents/original-document-preview.test.tsx) |
| 会话和运行 | 手填跳过命名、冲突优先正文、缺少终止工具、迁移、提交版本锁、墓碑重试、事件回放与重启 | [命名](../tests/grading/services/grading-naming-and-rename.test.ts) · [会话](../tests/grading/services/grading-session-service.test.ts) · [运行](../tests/grading/services/grading-run-service.test.ts) |
| 确认与导出 | 复核原因、阈值与批次设置、审计、同版本修复、结果篡改、三类导出和公式注入 | [确认](../tests/grading/services/grading-auto-confirm.test.ts) · [结果](../tests/grading/services/grading-result-service.test.ts) · [CSV](../tests/grading/services/grading-csv-export-service.test.ts) |
| 批次上传 | 单项隔离、共享附件筛选、无效替换保留旧项、提交与替换两种顺序、清理中断和恶意日志路径 | [上传事务](../tests/grading/services/grading-batch-upload-service.test.ts) · [页面恢复](../tests/grading/ui/grading-batch-page-rerender.test.ts) |
| 队列与恢复 | 会话预留、暂停、教师回答释放并发槽、旧租约失效、尝试上限、快照校验和 CSV 重建 | [状态](../tests/grading/services/grading-state-machine.test.ts) · [并发](../tests/grading/services/grading-concurrency.test.ts) · [恢复](../tests/grading/services/grading-recovery.test.ts) · [汇总](../tests/grading/services/summary-service.test.ts) |

批次在模型返回后、结果重命名后和 SQLite 终态提交前分别注入故障。核对正式结果唯一、有效结果不再调用模型、计数可重算。规模验收见[合成批次](../tests/grading/services/grading-batch-acceptance.test.ts)与[量化门槛](../plan.md#批量崩溃恢复与性能)。

### 前端与实机

- [首页](../tests/ui/dashboard-api.test.ts)用临时工作区验证计数、待复核入口和异常课程隔离。[静态资源](../tests/ui/web-assets.test.ts)覆盖直接访问及嵌套资源。主要业务页使用 `happy-dom` 真实组件行为测试（[评分表](../tests/rubric/rubric-page-behavior.test.tsx)、[资料库](../tests/knowledge/knowledge-library-behavior.test.tsx)、[答疑](../tests/qa/course-qa-page-behavior.test.tsx)、[单份批改](../tests/grading/ui/grading-page-behavior.test.tsx)、[批量批改](../tests/grading/ui/grading-batch-page-behavior.test.tsx)），不依赖脆弱的源码字符串匹配。其他页面按[前端开发](frontend.md#教师页面与状态)核对。
- [单份复核](../tests/grading/ui/grading-result-preview.test.tsx)和[批次复核](../tests/grading/ui/grading-batch-review-page.test.tsx)检查全屏、证据定位、保存中保护及切换学生。再测[导出页](../tests/grading/ui/grading-export-page.test.tsx)筛选、预览、勾选和返回。
- [批次验收服务](../scripts/acceptance/run-batch-grading-acceptance-server.ts)使用确定性替身。浏览器上传至少 30 份合成报告，验证并发 4、暂停恢复、切换两名学生、狭窄窗口滚动及 CSV 下载。发布包另按[实机用例](../docs/acceptance/windows-release-frontend-state-sync.md)执行。

## AI 质量基线

在仓库根目录执行 `npm run eval:offline`。该命令始终使用 Pi 的本地回放模型，不需要密钥。Windows 的 `npm run verify` 包含这项检查。[执行器](../evals/runner.ts)在合成的只读知识快照上答疑，在临时工作区创建设计草稿、冻结独立的评分标准、锁定提交并批改。每次批改创建新会话，只评估自动确认资格，不生成正式成绩。

| 项目 | 样本与判断 |
|---|---|
| 答疑 | [3 门课各 20 篇](../evals/fixtures/course.ts)，核对搜索顺序、30 道题的完整归档编号和全部引用的路径及起止行。回答必须包含准确的编号，编号仅部分匹配或同时给出其他编号均判错。另 10 道资料不足题必须标记不足且无引用。 |
| 评分表 | 检查加分制 2.0 的设计草稿、两个指定评分项、各项上限、步长、证据要求和程序校验结果。 |
| 批改 | 20 份合成观察报告各跑三次。[指标](../evals/metrics.ts)按百分制统计绝对误差、超过 10 分比例、逐项落在共识区间内的比例及同份最大分差。每轮独立应用[产品门槛](../plan.md#统一可量化验收门槛)，缺失结果不能通过。 |
| 解析 | [DOCX、PPTX、PDF](../evals/fixtures/formats.ts)包含相同的两行标记，检查顺序、重复和遗漏。 |

自动确认误判率的分母为具备自动确认资格的次数。标记必须复核、任一项超出允许区间或总分绝对误差超过 10 分时，具备资格即记一次误判。本版工程检查要求误判为零。没有符合资格的记录时，率为 `null`。单份耗时从会话创建到评分结果核验，P50/P95 使用最近秩。费用按 SDK 返回的美元估算累计，缺失时为 `null`。外部调用按模型流请求计数，回放次数另计。

[v4 基线](../evals/baselines/v4.json)锁定合成资料、Agent、工具与计分源码、评测器、依赖锁文件和模型配置。相较 [v3](../evals/baselines/v3.json)，指纹新增扣分复核实现。样本及参考不变，低分复核覆盖所有主体项，60 次离线回放中自动确认资格从 48 次降至 36 次，仍要求零误确认。SHA-256 计算前统一换行。变更后先用 `npm run eval:fingerprints` 核对差异，评审新版本并保留旧基线。离线结果必须匹配预期，耗时不参与精确比较。每次运行的本地 `evals/reports/` JSON 含环境、Git 与源码版本、逐题状态、用量、分数偏差和失败编号。退出码 1 表示未达标，2 表示无法启动或完成评测。报告不写入密钥、原始回答、作业正文或教师身份。

### 教师共识与真实评测

1. 首次执行 `npm run eval:review`，生成 `evals/private/packet.json` 和 `template.json`，同名文件不会覆盖。两位教师用独立副本盲评，之后汇总为同目录的 `consensus.json`，保留样本指纹。
2. [共识校验](../evals/review.ts)要求两个不同的匿名编号（如 T01 和 T02）。每份按方法设计、结果讨论的顺序填写两名教师独立分 `a`、`b` 和最终共识分 `scores`，每项为 0 到 5 的整数。两项允许范围 `ranges` 均含端点且须包含共识分。`review` 表示必须人工复核。教师负责确认独立评分和共识过程。
3. 真实评测会将合成材料发给外部模型并产生费用。只在授权后为单独进程设置 `RUN_REAL_AI=1` 和 `DEEPSEEK_API_KEY`，执行 `npm run eval:real -- --reviewed`。省略 `--reviewed` 时只比较合成参考值。教师记录不传给模型。每轮使用[固定配置](../evals/provider.ts)，完整运行含 101 个 Agent 任务，每个任务可能多次请求。不要在全局环境开启真实调用。
4. 教师按报告的 `failures` 和 `grading.deviations` 对照样本复核。报告保留 `acceptance: pending`。回放只验证工程链路，真实模型质量、10 份预算校准和 120 份正式批量验收另行记录。

## 真实模型与用户验收

仅在明确执行真实调用时设置 `RUN_REAL_AI=1`，并单独指定测试文件。调用会向外部模型发送合成输入并可能产生费用。[真实批改](../tests/grading/services/grading-real-provider.test.ts)读取 `DEEPSEEK_API_KEY`，按单份样例核对 16 条规则和 85/100。[真实评分表](../tests/rubric/rubric-real-provider.test.ts)读默认 Workspace 的旧配置字段 `deepseekApiKey`，无法直接用网页保存的 DPAPI 凭据。不要为测试把密钥写回明文配置。

[验收入口](../docs/acceptance/README.md)收录用例与实测证据。[里程碑](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md)维护推进条件。自动测试和实测证据不能代替用户结论。

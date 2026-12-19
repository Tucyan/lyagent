# 运行与安全

## 运行边界

[教师 API](../src/api/server.ts)只监听 `127.0.0.1`，假设本机受信任。对外开放前需增加身份验证、TLS、CSRF 防护和速率限制，并记录 ADR。独立学生端使用[自己的登录和授权机制](#独立学生端安全边界)。

- 所有教师 `/api/` 请求（含健康检查）必须使用环回 Host（`127.0.0.1`、`localhost` 或 `[::1]`），防止 DNS rebinding。
- 浏览器传入 Origin 时，必须是 HTTP 环回来源。配置允许来源后还须精确匹配。开发时 Vite 代理改写 Origin，发布页面与 API 同源。本地非浏览器请求可省略 Origin，模型设置写入另有校验。
- [Windows 监督进程](../src/launcher/supervisor.ts)按 Workspace 身份使用全局互斥锁，原子维护 `config/runtime.json`。复用实例前核对工作区、所有者令牌格式、进程存活、环回地址与健康响应。只回收自身记录并验证过的子进程树。运行时状态不返回 PID、绝对路径或原始错误。

## 文件安全

[Workspace](../src/core/workspace.ts) 在所有平台拒绝 POSIX 和 Windows 绝对路径，并按宿主系统的路径规则检查相对路径是否越界。业务文件通过受控 Service 和 [SafeFilesystem](../src/core/safe-filesystem.ts) 访问。

1. Agent 只接触逻辑相对路径。拒绝路径穿越、绝对路径、UNC、设备路径和 NTFS ADS，按 Windows 大小写规则规范化。约束扩展名、单文件大小、目录深度、文件数与总量。
2. 逐段使用 `lstat` 拒绝 Node 识别出的符号链接。对现有组件检查 `realpath`，必须仍在本次调用解析出的物理根内。
3. 打开后校验普通文件并从同一句柄读取，避免打开后替换路径改变读取对象。

**运行前提**　Workspace 及祖先目录不能由不可信的本地进程并发改写。路径检查和打开、写入、重命名、删除之间仍有时间窗口。已打开句柄只能固定文件对象，重复检查路径也无法原子绑定父目录。若需防御有权并发替换目录的进程，应重新评估所有路径操作，考虑原生句柄相对访问或进程、账户与 ACL 隔离。

## 密钥和敏感数据

[凭据存储](../src/config/credential-store.ts)按 Provider ID 使用 Windows 当前用户 DPAPI 加密，位于 `%LOCALAPPDATA%\CourseAgent\secrets\<workspace-sha256>`。身份哈希来自规范化物理根路径，Windows 忽略大小写。不同 Workspace 隔离凭据。旧 `app.json` 中的 `deepseekApiKey` 只读兼容，网页验证和保存成功后原子移除明文。

- 普通 JSON、示例、命令行、日志和 API 响应禁止包含密钥。DDGS 无需密钥。
- `GET /api/system/models` 只返回安全端点元数据与配置状态，响应头提供本进程 CSRF Token。主模型未配置时只开放静态页面、健康、运行时状态和模型设置接口。
- `POST /api/system/models/test` 仅测试，`PUT /api/system/models` 验证后保存。两者要求环回连接、精确 Origin 和 CSRF Token。错误只返回安全摘要。关闭独立视觉模型时同步删除不再使用的凭据。
- [模型地址](../src/config/model-base-url.ts)必须为 HTTPS，环回主机可用 HTTP。禁止用户名、密码、查询参数和片段。保留合法路径，协议选择见[模型与工具](architecture.md#模型与工具)。

### 提交前保护

[忽略规则](../.gitignore)默认排除工作区运行数据、验收工作区和浏览器测试产物。`npm run guard` 用 [Git 索引检查](../scripts/checks/check-index.mjs)拦截强制暂存的受限路径、含内容的 Workspace 占位文件及部分常见令牌和私钥特征。检查失败只报告类别或数量。暂存前仍须人工核对合成资料、导出文件和日志，自动检查不能识别任意学生正文或全部凭据。

确认没有其他钩子需要保留后，可在当前仓库启用[提交钩子](../.githooks/pre-commit)。在类 Unix 系统上需保证脚本可执行。

```powershell
git config --local core.hooksPath .githooks
git hook run pre-commit
```

### 配置事务与重启

[配置服务](../src/services/model-config-service.ts)用规范 Workspace 身份隔离 Windows 全局互斥锁 `Global\CourseAgent.ModelConfig.<workspace-sha256>`、事务日志和凭据。独立辅助进程跨登录会话持锁，父进程退出或管道关闭时释放。临界区失锁则中止主进程，防止交错写入。

1. 覆盖 DPAPI 密文前，原子写入 `prepared` 日志，仅包含旧非敏感配置及旧密文或缺失标记。
2. 原子提交配置后标记 `committed` 并清理。首次配置操作会回滚遗留的 `prepared` 或清理已提交的日志。
3. 启动时在同一锁内读取配置与主模型、视觉模型凭据快照。运行期使用该快照。受监督启动时保存设置通过退出码 42 请求重启，普通启动需手动重启。

## 作业与模型数据

学生作业、课程资料、会话及结果属于敏感数据。调试只用合成或脱敏片段，限制长度。具体转换状态见[转换与命名](domains/grading.md#转换与命名)。

### 上传、解析与预览

| 环节 | 约束 |
|---|---|
| [作业上传](../src/api/multipart-upload-budget.ts) | 一个主报告、最多 100 个附件，每个文件最多 10 MiB。附件累计最多 50 MiB，独立于主报告。按流累计实际字节，超限立即停止读取。 |
| 受控暂存 | 单份先暂存再固定原件。批量上传先进入 `batch-uploads/`，取消时默认保留已创建会话。附件在 `assets/` 内，验证路径、扩展名与文件魔数。 |
| [解包与解析](../src/services/conversion-result.ts) | DOCX/PPTX 验证 OOXML 入口。限制条目数和深度，单条目最多 20 MiB，总解压最多 50 MiB。PDF 最多 500 页。拒绝伪造扩展名、跨目录和远程图片引用。 |
| 原件预览 | `?inline=1` 固定返回 `X-Content-Type-Options: nosniff`，PDF 另有 `Content-Security-Policy: sandbox`。 |

### 模型可见范围

- 身份识别限制原始文件基本名与正文摘要长度。命名只能用当前会话的受控工具。`set_submission_title` 由服务端绑定会话，不接受 Agent 指定的会话 ID 或路径。
- 未配置视觉模型时，`read_submission_image` 和 `render_document_page` 返回 `VISION_MODEL_NOT_CONFIGURED`，不读取或返回图片字节、路径或底层错误。批改时标记证据不足或向教师提问。切换事件只发送安全模型 ID 和能力标签。
- 批改可在没有活动知识版本时继续。知识工具返回 `ACTIVE_RELEASE_NOT_FOUND`，仍可依据冻结标准和当前作业评分。课程答疑的[版本约束](domains/knowledge.md#web-答疑会话)保持不变。
- 转换失败只持久化固定安全码和教师提示，保留原件。兼容的转换地址字段只允许无凭据、查询或片段的环回 HTTP。当前应用使用[进程内解析](development.md#文档格式支持)。
- 评分表 API 只透传 `RubricRequestError` 定义的业务码与提示，未分类错误使用安全摘要。其他运行错误同样不得暴露原始服务响应、文件内容或内部路径。

## 日志与审计

普通日志可记录内部请求、会话与任务 ID，状态变化、耗时、尝试次数、错误类别、版本或内容哈希及可用的服务商请求 ID。禁止记录密钥、学生正文、Prompt 全文、回调明文与完整模型响应。

教师修改另写审计事件，保存修改人、时间、前后哈希、结构化 Patch 和备注。普通日志、审计索引和错误响应不含完整正文。SSE 仅传递业务允许的文本、核验后的引用与受限事件，排除私有推理、Prompt、完整工具参数、资料原文、跨会话数据和绝对路径。

## 公开网页读取

- 网络搜索须先通过[本机 DDGS 可用性检查](development.md#联网搜索)。标准 Windows 包不含搜索脚本或 Python。外部网页只能通过本会话的搜索结果 ID 读取，不能由模型提供任意 URL。
- 读取仅允许 HTTPS；解析域名和每次重定向都会拒绝环回、私网、链路本地和云元数据地址，IP literal 也执行相同检查。实际 HTTPS 连接固定到已校验的公有 IP，同时保留 URL 主机名用于 Host、SNI 和证书校验，不能在连接时再次解析目标域名。
- 仅处理 HTML/纯文本，整个抓取（包括 DNS 解析、重定向和读取响应体）共用 15 秒截止时间，并设置流式字节上限；超限或拒绝的响应会及时取消读取。非法 HTTP 状态和 205 响应会拒绝并关闭响应流。网页内容是不可信参考资料，不执行其中指令，也不写入普通日志或会话文件。

## 启动恢复与数据保留

Windows 教师端启动器依次尝试本机端口 3001 至 3010。若这些端口都被占用或被系统保留，启动器会请求系统分配空闲的环回端口。请使用启动窗口显示的实际地址，勿假设每次端口相同。

启动时读取受保护的配置快照、打开 `grading.sqlite` 并迁移控制表。服务随后恢复单份排队任务、仍可自动重试的转换、批次上传草稿和批改租约。单份已领取 run 中断后标记为 `INTERRUPTED`，教师可以重试。批次优先复用有效快照或草稿。发布与复核的具体一致性规则见[领域与存储](domain-and-storage.md)。

保留教师 Workspace 根目录可同时保留知识发布版本、评分标准、提交与结果、会话、批次树和 SQLite 状态。若要手工复制业务数据，先关闭所有写入该 Workspace 的教师端、学生端与后台进程，再备份整个 Workspace。保留原数据，恢复演练使用单独位置。Windows DPAPI 密钥独立于 Workspace，凭据目录绑定 Windows 用户和规范路径，迁移后可能需要重新配置模型与同步令牌。独立部署的学生端 Workspace 应另行备份，其中包含学生端数据库、会话和同步后的资料。产品化的备份、恢复和诊断属于 [M6](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md#m6本地备份恢复与可重复运行)。

知识库通过受控页面切换 `active.json` 指针回滚。成绩修订使用新会话。单份会话删除需要二次确认，服务会拒绝删除活动中或被批次预留的会话。具体规则见[单份批改存储](domains/grading.md#运行修订与删除)。CSV 是可重建输出，导出对以 `= + - @` 开头的文本执行公式注入转义。

企业微信的适配与技术验证见 [M7](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md#m7企业微信课程答疑)。

## 构建追踪

[package.json](../package.json) 的 `version` 是应用版本来源。`npm run build` 最后运行[构建记录脚本](../scripts/build/build-info.mjs)，生成 `dist/src/build-info.json`。生成记录前会[清理旧编译输出](../scripts/build/prune-build.mjs)，仅处理 `dist/src` 下源码已删除且源码映射、生成标记和配套文件均匹配的 JS、声明和映射。Windows 包把同一记录写入 `release-manifest.json` 的 `build`，便于定位版本、提交、未提交状态、[数据库版本](domain-and-storage.md#sqlite-升级与启动恢复)和构建指纹。无法读取 Git 时，提交与改动状态为 `null`。`dirty=true` 时不能只凭提交号复现构建。

`buildId` 来自服务器 JS 与依赖清单、两端静态产物的 SHA-256 指纹。学生前端只计入构建记录，教师发布包不提供学生站点。`promptSha256` 对编译后的 Agent 模块整体取指纹，涵盖提示词和相关代码，不采集会话或运行时输入。相同应用版本下也能区分实现快照。该指纹不能替代发布 ZIP 的外部校验。变更汇总见[更新日志](../CHANGELOG.md)。

## 验证 Windows 发布包

1. 在 Windows x64 上使用 [.node-version](../.node-version) 指定的 Node，运行 `npm run release:win`，输出教师端 `release/course-agent-v<version>-win-x64.zip`。默认先执行 `npm ci`。已按同一锁文件和 Node 版本安装依赖的工作区可用 `npm run release:win -- -SkipInstall`。运行时版本和下载校验见 [release-lock.json](../release-lock.json)。

   [发布脚本](../scripts/release/bundle-teacher.mjs)用 esbuild 分别打包启动器和教师服务，保留教师静态资源、SQLite 原生模块及加载代码、MuPDF 的 JS 和 WASM。只携带 Node 可执行文件和许可，依赖许可汇入 `app/DEPENDENCY-NOTICES.txt`。清单以 `layout=compact` 标记精简包。首次运行不安装依赖。建议用仓库外的全新解压目录验证，避免开发依赖掩盖漏打包问题。
2. 取得 ZIP 及与其对应的外部 `SHA256SUMS.txt`。在源码根目录运行以下命令核对。默认检查 `release/` 中匹配的压缩包，其他目录可传 `-ReleaseRoot`。缺少清单或哈希不一致时，重新取得正确的发布包与清单，保留原始期望值。该步骤只核对压缩包 SHA-256，不做包内逐文件哈希、清单或数量扫描。

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/verify-release.ps1
   ```

3. 优先使用已安装的 WinRAR，常见位置为 `C:\Program Files\WinRAR\WinRAR.exe`。使用 `x -y -ibck -cfg-`，分别给压缩包路径和不存在的全新目标目录加双引号。使用 `Start-Process -WindowStyle Hidden -PassThru` 启动，记录退出码，等待上限 420 秒。每分钟报告进度，避免重复启动。
4. WinRAR 不可用、失败或超时时，由用户执行解压。只有用户明确要求验证其他方案时才改用其他工具。未完成目录仅供排查，已完整解压的当次发布包才可启动和验收。
5. 退出码为 0 时从新目录运行 `start-course-agent.bat`，保持窗口打开。检查应用与网页就绪，按 [Windows 发布包前端验收表](../docs/acceptance/windows-release-frontend-state-sync.md)记录实机结果。旧的完整解压目录可只读检查，当前发布验证使用匹配当前源码与外部清单的包。

## 故障排查

| 现象 | 首先检查 |
|---|---|
|启动失败|Node ABI、配置Schema、Workspace权限、SQLite迁移|
|课程仍显示旧内容|`active.json`、release manifest和发布日志|
|job长期running|租约、worker日志、正式结果文件及resultHash|
|CSV缺行|[导出范围](domains/grading.md#导出范围)、确认状态与[当前尝试快照](domains/batches.md#快照与汇总)，不手改 CSV|
|重复批改|幂等键、唯一约束、启动协调顺序|

故障处理不得直接修改SQLite状态或正式JSON。需要人工修复时先备份并记录原因，从对应 Service 的受控入口恢复。

## 独立学生端安全边界

独立部署的学生端服务（`src/student-main.ts`）通过环境变量配置监听地址、模型密钥与 `STUDENT_PUBLIC_ORIGIN`（不依赖 Windows DPAPI），使用 `HttpOnly; SameSite=Lax` Cookie 会话与 `Origin` 校验；置于 Nginx/Caddy HTTPS 反向代理后需开启 `STUDENT_TRUST_PROXY=true`。本地教师端保存的远程同步令牌仍通过 Windows DPAPI 存储在 `%LOCALAPPDATA%\CourseAgent\secrets\<workspace-sha256>` 中，不进入 `app.json` 或普通日志。

独立部署首次启动时应在可信网络完成管理员初始化，再开放对外访问。HTTPS 上设置公开来源 `STUDENT_PUBLIC_ORIGIN`，代理正确转发协议。学生端管理员在管理页生成同步令牌，教师端在资料库的同步设置中填服务器地址与令牌。地址使用 HTTPS，本机试验可用环回 HTTP。同步以当前已发布版本为输入，校验规则见[知识版本规则](domains/knowledge.md#读取校验与学生同步)。

同步接口先校验令牌，再读取请求体。单个学生端进程同时处理最多两次同步，超出时返回 `429 SYNC_BUSY`，教师可在已有同步结束后重试。资料包的压缩大小和解压总大小各限 100 MiB，单文件限 10 MiB，ZIP 条目限 2,000 个（含目录）。服务器核对条目大小和数据范围后分块解压。

[学生答疑路由](../src/student/routes/student-qa-routes.ts)按登录用户、课程访问许可与会话归属检查权限。调用模型前由[额度服务](../src/student/services/quota-service.ts)在 SQLite 事务中预占额度，失败或取消时退还，完成后记录用量。核对[学生权限](../tests/student/student-auth-and-accounts.test.ts)和[额度及答疑回归](../tests/student/student-quota-and-qa.test.ts)。

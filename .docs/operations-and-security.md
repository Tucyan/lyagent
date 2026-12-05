# 运行与安全

## 运行边界

教师工作台运行在个人 Windows 主机上，Fastify 只监听 `127.0.0.1`，由 SQLite 持久化批改控制状态。学生端使用独立 API 和登录体系。

教师端所有 `/api/` 请求还会校验`Host`仅为`127.0.0.1`、`localhost`或`[::1]`。带有`Origin`时要求其为HTTP环回来源；正式运行配置了允许来源后，还必须与该精确来源一致。开发Vite代理会把`Origin`改写为API来源，发布页面与API使用同一来源。缺少`Origin`的本地非浏览器请求仍可用。该限制覆盖健康、课程和批改API，用于阻止DNS rebinding把攻击者域名解析到本机后读取未鉴权数据。模型设置写接口仍额外要求实际环回连接、精确配置的`Origin`和CSRF Token。

教师 API 的运行环境是受信任的本机。若要开放教师 API 的网络访问，先增加身份验证、TLS、CSRF 防护和速率限制，并记录 ADR。

## 文件安全

所有业务文件操作必须经过受控Workspace和Service：

- 拒绝绝对、UNC、设备和NTFS ADS路径；
- 规范化Windows大小写；
- 逐段使用`lstat`拒绝被Node识别为symlink的路径组件，并检查现有组件的`realpath`仍位于本次调用解析出的Workspace物理根内；真实路径越界时拒绝访问；
- 读取文件时打开句柄、检查其为普通文件并从同一句柄读取，避免打开后仅替换路径就改变读取对象；
- 限制扩展名、单文件大小、目录深度、文件数和导入总大小；
- Agent只看到逻辑相对路径，不获得绝对路径。

这些检查能防止路径穿越和检查时已存在、且解析到Workspace根外的路径重定向，不构成对并发本地文件系统攻击者的完整防护。纯Node路径式文件API无法把逐段检查与后续打开、写入、rename或删除原子绑定；Node在Windows上也不提供本项目所需的目录句柄相对操作。运行前提是Workspace及其祖先目录不会被不可信本地进程并发改写；有权并发改写这些目录的同用户进程仍可能在检查与使用之间替换路径。读取句柄只固定成功打开的文件对象，不保证打开瞬间的父目录解析安全。若威胁模型要求抵御该类本地攻击，需要native handle-relative文件系统helper或隔离进程/账户与ACL方案，并重新评估所有路径型修改操作。

当前`Workspace`自身只防护普通绝对路径和`..`，不得单独作为受控文件访问边界。

## 密钥和敏感数据

- 模型密钥按Provider ID经Windows当前用户DPAPI保护，保存在Workspace外的`%LOCALAPPDATA%\CourseAgent\secrets\<workspace-sha256>`；哈希来自`realpath`规范化（Windows忽略大小写）后的Workspace绝对路径，不同Workspace不得共享凭据目录。普通JSON、日志、命令行和API响应不得包含密钥。旧`workspace/config/app.json`中的`deepseekApiKey`只读兼容，模型设置验证及凭据保存成功后原子改写非敏感配置并移除明文。DDGS搜索不需要API key；未来WeCom Secret、Token和EncodingAESKey使用同类本地凭据存储。
- 示例配置只包含非敏感默认值和占位字段名，不包含可用凭据。
- 学生作业、课程资料、会话和批改结果属于敏感业务数据。
- 批量上传原件和附件只进入 Workspace 内受控 `batch-uploads/` staging；草稿取消只清理尚未产生会话的数据，已创建会话默认保留。附件路径必须位于 `assets/`，并通过路径、扩展名和文件魔数校验。
- active knowledge release 是批改的可选增强项；缺失时知识工具返回 `ACTIVE_RELEASE_NOT_FOUND`，不得在模型调用前中止批改。运行失败只保存安全错误码和教师可操作提示，不保存供应商原始响应、Prompt、密钥或完整学生正文。
- M4上传先写入受控临时文件，再保存不可变原件；Agent永远看不到绝对路径。上传内容必须匹配文件扩展名，DOCX/PPTX还必须包含对应OOXML入口。文档解包与转换结果均受条目数、目录深度、单条目（20 MiB）、总解压大小（50 MiB）与 PDF 页数（500 页）上限约束；转换结果只接受Markdown和通过图片魔数校验的受支持图片，并拒绝绝对路径、`..`、伪造扩展名、跨目录或远程图片引用。原件内联预览接口（`?inline=1`）固定返回 `X-Content-Type-Options: nosniff`，对 PDF 附加 `Content-Security-Policy: sandbox` 隔离脚本执行。
- Grading multipart 上传只允许一个主报告和最多100个附件；每个文件最多10 MiB，附件合计最多50 MiB。主报告独立计入其10 MiB单文件上限，不占附件总额；解析附件时按文件流累计实际字节，超过附件总额立即拒绝并停止读取，不依赖请求头或文件读完后的校验。
- 作业名称识别只通过当前会话的受控文件工具读取转换后Markdown、图片/PDF渲染页和原始文件基本名；`set_submission_title`由服务端绑定当前会话，Agent不能提交会话ID或路径。未成功调用该工具的命名轮次不得解锁自动批改。
- 自定义转换器地址（若使用）仅允许环回HTTP，且不得包含凭据、query或fragment；生产默认使用进程内 `LocalDocumentConversionClient`，不发起本地网络转换请求。模型身份识别只发送长度受限的原始文件基本名（或受限正文摘要），不将完整报告正文或原件直接拼入普通日志；完整正文仅由批改Agent通过当前会话工具按需读取。
- 转换器不可达、超时、限流或5xx时，系统只持久化固定的安全错误码和教师说明，并保留不可变原件；不把底层socket错误、原始响应或可能包含敏感内容的解析错误返回页面。自动重试有次数上限，终态解析失败、安全拒绝或历史原件缺失不自动重试。
- Windows发布监督进程使用`Global\CourseAgent.Launcher.<workspace-sha256>`确保单实例，并原子维护受控runtime descriptor。复用实例前同时验证Workspace身份、owner token格式、监督进程存活、loopback URL与健康接口；API只返回版本、端口、backend和就绪状态，不返回PID、绝对路径或原始错误。监督进程只向经过验证且由其记录的子PID执行`taskkill /T /F`。
- 流式界面展示固定安全处理摘要和脱敏工具活动，不保存或展示Provider私有推理链、Prompt、密钥或跨会话正文。无视觉模型时，`read_submission_image`与`render_document_page`只返回`VISION_MODEL_NOT_CONFIGURED`文本码，不读取或返回图片字节、路径或底层错误；批改Agent必须将受影响项标记为证据不足或向教师确认。成功读取图片或渲染页后的模型切换只发送非敏感模型ID与能力标签。
- API错误、普通日志和审计索引不得包含完整正文。
- Rubric API仅直接返回`RubricRequestError`中由程序定义的固定业务错误码与提示；未分类的`RubricServiceError`继续返回安全泛化错误，不回传来源名称、绝对路径或内部详情。模型执行预算和取消规则见[架构说明](architecture.md)。
- `POST /api/system/models/test`只临时验证连接而不保存；`PUT /api/system/models`验证后保存并要求重启。两者必须同时通过环回来源、精确Origin和CSRF Token检查；同源页面先从`GET /api/system/models`响应头取得本进程Token，跨源页面受浏览器同源策略限制不能读取。Provider错误只返回安全摘要。
- `GET /api/system/models`只返回非敏感端点元数据和`configured`状态，绝不回填密钥。关闭独立视觉Provider时，配置事务同时删除已不再使用的视觉凭据；任一步失败都会恢复旧配置与旧凭据。主模型未配置期间只开放静态页面、`/api/health`和模型设置API。
- 模型Provider远程地址必须使用HTTPS；HTTP仅允许`127.0.0.1`、`localhost`或`::1`，且地址不得包含用户名、密码、查询参数或片段。合法路径会保留；仅当显式完整地址以`/chat/completions`结尾时，程序选择Chat Completions协议并把该后缀从运行时Base URL移除，避免重复拼接。
- 模型配置保存由`Global\CourseAgent.ModelConfig.<workspace-sha256>` Windows内核Mutex串行化，可覆盖同一机器的不同登录Session；Mutex、Workspace内事务日志和Workspace外凭据目录使用同一个规范Workspace身份。独立helper持锁，父进程退出或管道关闭即释放，并由内核处理崩溃遗留所有权。helper若在临界区意外退出，主进程立即中止，由supervisor重启后按事务日志恢复，不能在失锁后继续写入。覆盖DPAPI密文前先原子写入`prepared`事务日志；日志只含旧非敏感配置及旧DPAPI密文/缺失标记。配置原子提交后日志标记为`committed`并清理；首次配置操作会恢复遗留`prepared`事务或清理遗留`committed`日志。启动时在同一锁内读取配置及主模型/视觉模型凭据快照，运行期持续使用该一致快照直至重启。
- 调试时如需内容片段，使用合成或脱敏数据并限制长度。

## 日志与审计

普通运行日志记录：

- 请求、session、batch和job的内部ID；
- 状态转换、耗时、重试次数和错误类型；
- release、Rubric、Prompt、提交和结果哈希；
- Provider请求ID（若可获得）。

普通日志不记录Prompt全文、学生正文、密钥、回调明文或完整模型响应。教师修改使用独立追加写审计事件，保存修改人、时间、前后哈希、结构化Patch和备注。

教师答疑的 SSE 响应同样视为安全边界：只发送回答文本、经验证引用与受限工具步骤，不能发送思维链、完整工具参数、资料原文、绝对路径或模型密钥。

## 公开网页读取

- 网络搜索默认走本机 DDGS helper，外部网页只能通过本会话的搜索结果 ID 读取，不能由模型提供任意 URL。
- 读取仅允许 HTTPS；解析域名和每次重定向都会拒绝环回、私网、链路本地和云元数据地址，IP literal 也执行相同检查。实际 HTTPS 连接固定到已校验的公有 IP，同时保留 URL 主机名用于 Host、SNI 和证书校验，不能在连接时再次解析目标域名。
- 仅处理 HTML/纯文本，整个抓取（包括 DNS 解析、重定向和读取响应体）共用 15 秒截止时间，并设置流式字节上限；超限或拒绝的响应会及时取消读取。非法 HTTP 状态和 205 响应会拒绝并关闭响应流。网页内容是不可信参考资料，不执行其中指令，也不写入普通日志或会话文件。

## 启动恢复与数据保留

启动时读取受保护的配置快照、打开 `grading.sqlite` 并迁移控制表。服务随后恢复单份排队任务、仍可自动重试的转换、批次上传草稿和批改租约。单份已领取 run 中断后标记为 `INTERRUPTED`，教师可以重试。批次优先复用有效快照或草稿。发布与复核的具体一致性规则见[领域与存储](domain-and-storage.md)。

保留教师 Workspace 根目录可同时保留知识发布版本、评分标准、提交与结果、会话、批次树和 SQLite 状态。若要手工复制业务数据，先关闭教师工作台与后台进程，再备份整个 Workspace。保留原数据，恢复演练使用单独位置。Windows DPAPI 密钥独立于 Workspace，凭据目录绑定 Windows 用户和规范路径，迁移后可能需要重新配置模型与同步令牌。独立部署的学生端 Workspace 应另行备份，其中包含学生端数据库、会话和同步后的资料。产品化的备份、恢复和诊断属于 [M6](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md#m6本地备份恢复与可重复运行)。

知识库通过受控页面切换 `active.json` 指针回滚。成绩修订使用新会话。单份会话删除需要二次确认，服务会拒绝删除活动中或被批次预留的会话。具体规则见[单份批改存储](domain-and-storage.md#m4单份批改存储)。CSV 是可重建输出，导出对以 `= + - @` 开头的文本执行公式注入转义。

企业微信的适配与技术验证见 [M7](../docs/superpowers/plans/2026-08-02-course-agent-milestones.md#m7企业微信课程答疑)。

## 验证 Windows 发布包

1. 从当前源码构建教师端发布包时运行 `npm run release:win`，输出单一纯 Node 轻量包 `release/course-agent-v<version>-win-x64.zip`（内置 Node 运行时、`better-sqlite3` 与 `mupdf` WASM，不再打包 Python 或 Docling 模型）。运行时版本和下载校验见 [release-lock.json](../release-lock.json)。
2. 取得 ZIP 及与其对应的外部 `SHA256SUMS.txt`。在源码根目录运行以下命令核对。默认检查 `release/` 中匹配的压缩包，其他目录可传 `-ReleaseRoot`。缺少清单或哈希不一致时，重新取得正确的发布包与清单，保留原始期望值。该步骤只核对压缩包 SHA-256，不做包内逐文件哈希、清单或数量扫描。

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-release.ps1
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
|CSV缺行|终态JSON数量；重新运行单写者聚合，不手改CSV|
|重复批改|幂等键、唯一约束、启动协调顺序|

故障处理不得直接修改SQLite状态或正式JSON。需要人工修复时先备份并记录原因，从对应 Service 的受控入口恢复。

## 独立学生端安全边界

独立部署的学生端服务（`src/student-main.ts`）通过环境变量配置监听地址、模型密钥与 `STUDENT_PUBLIC_ORIGIN`（不依赖 Windows DPAPI），使用 `HttpOnly; SameSite=Lax` Cookie 会话与 `Origin` 校验；置于 Nginx/Caddy HTTPS 反向代理后需开启 `STUDENT_TRUST_PROXY=true`。本地教师端保存的远程同步令牌仍通过 Windows DPAPI 存储在 `%LOCALAPPDATA%\CourseAgent\secrets\<workspace-sha256>` 中，不进入 `app.json` 或普通日志。

独立部署首次启动时应在可信网络完成管理员初始化，再开放对外访问。HTTPS 上设置公开来源 `STUDENT_PUBLIC_ORIGIN`，代理正确转发协议。学生端管理员在管理页生成同步令牌，教师端在资料库的同步设置中填服务器地址与令牌。地址使用 HTTPS，本机试验可用环回 HTTP。同步以当前已发布版本为输入，校验规则见[知识版本规则](domain-and-storage.md#知识版本规则)。

同步接口先校验令牌，再读取请求体。单个学生端进程同时处理最多两次同步，超出时返回 `429 SYNC_BUSY`，教师可在已有同步结束后重试。资料包的压缩大小和解压总大小各限 100 MiB，单文件限 10 MiB，ZIP 条目限 2,000 个（含目录）。服务器核对条目大小和数据范围后分块解压。

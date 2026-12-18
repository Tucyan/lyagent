# 知识发布与答疑

[存储总览](../domain-and-storage.md) · [资料服务](../../src/services/material-service.ts) · [发布校验](../../src/services/material-release-verifier.ts) · [资料模型](../../src/services/material-model.ts) · [资料校验](../../src/services/material-validation.ts) · [知识读取](../../src/services/knowledge-service.ts) · [发布回归](../../tests/knowledge/knowledge-release.test.ts)

## 知识版本规则

教师可以浏览历史 release。修改时从所选版本创建带 `baseReleaseId` 的新导入，写入其 `staging/`。发布之前，答疑继续读取活动版本。资料导入格式见[开发指南](../development.md#文档格式支持)。

### 草稿编辑

PPTX 的 PNG、JPEG、GIF 和 WebP 插图由教师端按课程保存在 `knowledge/<courseId>/slide-images/`。文件名由 SHA-256 和扩展名组成。Markdown 只保留 `#slide-` 开头的图片引用。教师端草稿和版本预览按当前课程读取并二次校验图片（支持 `ETag`/`304` 协商缓存与点击放大，缺失时显示提示），答疑与学生端不传输图片字节并将未改写的 `#` 图片引用降级为可读文本占位。插图可以在多个版本间复用，删除草稿不会清理插图，删除课程时一并清理。

- 同一课程可有多个 `ready` 草稿。管理页列出草稿，刷新恢复最近更新的一份。
- 按 Workspace 和导入 ID 在进程内串行校验及写入。正文保存带 `expectedVersion`，成功递增版本，用路径、来源章节和正文 SHA-256 重建 manifest 哈希。
- 重命名、移动或重新整理都以已保存的正文和文件集合为准。`rerun` 处理就绪草稿时校验可选版本，保留首个标题之前的导语，跳过围栏中的标题标记。生成计划后复核状态和版本，变化则报冲突，提交时更新章节索引。不可复活已删除文件。

### 教师发布与回滚

1. 从当前草稿构建候选目录，检查路径、正文、链接、图片、树和 manifest。将候选 release ID、草稿版本和 manifest 哈希写入导入记录。验证后原子移入 `releases/`。
2. 同一课程的发布和回滚在进程内串行替换 `active.json`。替换前失败保留旧指针和可编辑草稿。相同版本与哈希重试复用候选 ID。
3. 指针成功后保存发布状态并清理草稿。若记录写入中断，后续发布、回滚或草稿修改会根据仍指向该 release 的指针补齐状态。重发已发布请求返回原结果，不能撤销之后的回滚。
4. 历史列表按时间倒序，隔离索引缺失或损坏的目录。已经移入发布目录的候选可能仍在等待切换指针。回滚前校验目标，保留历史目录。

### 读取校验与学生同步

- 每次读取由[发布校验器](../../src/services/material-release-verifier.ts)核对活动指针、release 元数据、manifest 哈希和完整树。新版本索引绑定逐文件 SHA-256，检索或返回目标正文前验证内容，无需为每次列表请求扫描全部正文。
- [知识检索](../../src/services/knowledge-service.ts)先返回实际命中的正文行，保留原始行号。仅标题或路径命中的文档各补一条首行预览，合并后再[分页](../../tests/knowledge/knowledge-search.test.ts)。
- 旧版缺少逐文件索引时，持久的 `MaterialService` 首次扫描并验证全文，再缓存预期哈希。后续仍核对原始 draft 保护的树及所读文件。缺少原始 draft 或树不一致时拒绝读取，缓存不改写旧版本。
- [教师同步客户端](../../src/services/student-sync-client.ts)只推送已验证的活动版本。[学生同步服务](../../src/student/services/knowledge-sync-service.ts)在暂存目录校验元数据、树、manifest 和全部正文，旧格式重算全文哈希。进程内同一 Workspace、同一课程串行提交，最后切换指针。
- 重复同步重验已存版本，同 ID 内容冲突则拒绝。校验失败清理暂存，切换失败保留已验证目录供重试，两者均保留旧指针。令牌和包限制见[学生端安全边界](../operations-and-security.md#独立学生端安全边界)。

## Web 答疑会话

[教师会话](../../src/services/session-service.ts)与[学生会话](../../src/student/services/student-session-service.ts)按各自身份范围持久化。教师同一服务实例按课程与会话串行处理追加、重命名和删除。排队操作复读状态，不能用旧快照重建已删除的会话。该锁不支持多进程共写。

| 时点 | 检查与行为 |
|---|---|
| 创建与追问 | 新会话绑定活动 `releaseId`。追问前发现切换则返回 `SESSION_RELEASE_CHANGED`，学生此时尚未预占额度。教师会话保留最近 20 条消息。 |
| 取证 | 课程引用必须落在本轮已读取的路径和行号内。网络引用必须来自本会话已搜索且已读取的[网页](../operations-and-security.md#公开网页读取)，只保存来源信息与行号。 |
| 提交 | `submit_answer` 核验引用，持久化前复核活动版本。期间切换则丢弃该轮并退还学生额度。进入提交边界后不可取消，之后的版本切换不改变历史答案绑定。 |
| 展示 | 教师页面把 `final` 之前的增量作为过程展示，正式回答只取 `final.answer`。显式停止的未完成轮次不保存。 |
| 预览 | 用会话 ID 核对已存引用和当前版本。版本已切换返回 `409 CITATION_RELEASE_CHANGED`。学生引用另核对 `citationSourceId`，旧引用缺少凭据时返回 `409 CITATION_RELEASE_UNVERIFIED`，即使回滚也不能绕过校验。历史缺少 `type` 的引用按课程引用兼容。 |

配置模型后，首轮结束在 `final` 后尝试生成标题。`renameIfUntitled` 在会话锁内保护手工标题，失败回退至问题摘要，后续不重试。学生端标题消耗计入当轮账本。删除前由前端二次确认，只删除该会话。

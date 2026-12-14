# 2026-12-14 工程深化与干净提交验证

Windows x64，Node.js 24.11.1，npm 11.6.2，Chrome 158.0.8127.108。验证提交为 `f2dec54a1a32ee760fbfabfa0573ffae5baaf1e9`（`dirty=false`）。仅使用合成数据，未触发远端 CI 或真实模型调用。[复测方法](../../.docs/testing.md#性能测量)与[离线评测说明](../../.docs/testing.md#ai-质量基线)适用于本记录。

## 全量自动门禁（`npm run verify`）

在默认开发端口 `3010 / 3011 / 5173 / 5174` 均空闲的干净工作树上执行 `npm run verify`，全部门禁一次性通过（退出码 `0`）：

| 门禁 | 结果 |
|---|---|
| `env:check` | Node 24.11.1 / npm 11.6.2、SQLite ABI 137、MuPDF WASM、目录隔离、默认端口和 DDGS Python 依赖均通过 |
| `guard` / `config:check` / `format:check` | 索引无违禁文件、配置示例一致、渐进格式化目标全部符合 Prettier 风格 |
| `lint`（ESLint + `architecture:check`） | 0 违例；历史样式分区由 20 减至 16，现代样式表增至 12（全部 `0 !important`），全库 `!important` 由 207 降至 99 |
| `typecheck` | 服务端、教师前端、学生前端、测试及工具脚本共 5 套 tsconfig 均通过 |
| Vitest 全量测试 | `126 passed \| 2 skipped (128)` 文件，`880 passed \| 2 skipped (882)` 用例（2 项真实模型测试按配置跳过）；6 个源码字符串测试已全部替换为 `happy-dom` 行为测试 |
| `test:e2e` | Playwright `4 passed (11.0s)`，覆盖批量上传恢复与确认导出、评分表新建防溢出、窄屏删除按钮防遮挡及全屏预览与细则展开收起 |
| `eval:offline` | `passed: true`、`matches: true`（匹配 `v1` 基线指纹），30 题可答全对（引用准确率 100%）、10 题资料不足、20 样本 × 3 轮批改 `mae=0` / `inRange=1` / `falseAuto=0` / `maxSpread=0`，回放 242 次、外部调用 0 次 |

## 性能基准（`npm run benchmark`）

### 双端入口

| 页面 | 产物 JS / CSS 字节 | 首次加载 JS 字节 | 输入框可见时间（毫秒） | 中位数 |
|---|---:|---:|---|---:|
| 教师设置 | 1,199,466 / 265,693 | 253,281 | 161、132、163 | 161 |
| 学生登录 | 690,798 / 197,590 | 210,936 | 110、129、123 | 123 |

评分表与侧栏历史样式迁出并清理 42 条重复定义后，教师端合并 CSS 产物由 `270,399` 字节降至 `265,693` 字节（减少约 4.7 kB）。

### DOCX 解析

每份 3,177,749 字节（3,200 段合成正文）：

| 份数 | 整组耗时 ms | 健康请求 ms | 最大事件循环延迟 ms | 累计峰值 RSS MiB |
|---:|---:|---:|---:|---:|
| 1 | 27 | 29 | 31 | 194 |
| 4 | 96 | 103 | 102 | 238 |

## 构建指纹（`dirty=false`）

| 项目 | 值 |
|---|---|
| 提交 SHA | `f2dec54a1a32ee760fbfabfa0573ffae5baaf1e9`（`dirty: false`） |
| 构建 ID | `d4cf0bb434d0da9a946127b901effd07209d307746894ce6f33379e0506302cd` |
| 支持的数据库版本 | 教师批改 7，上传迁移 3，学生端 1 |
| Agent 模块 SHA-256 | `c09271f3256414382c604cdfbd621e40daf644c2b9de628c43a6a4bb139f31e8` |

本记录验证了工程深化改动的离线正确性与干净工作树构建指纹，未改动产品里程碑或 M4/M5 用户验收状态，远端 GitHub Actions（Windows + Ubuntu）待推送后由远端运行记录确认。

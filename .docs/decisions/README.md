# 架构决策记录

本目录记录影响多个模块、会长期存在且较难撤销的架构决策。小型实现选择、依赖升级和临时方案不创建ADR。

## 索引

| ADR | 状态 | 决策 |
|---|---|---|
|[0001](0001-filesystem-and-sqlite-boundary.md)|Accepted|教师工作台的业务内容使用文件，任务控制状态使用 SQLite|
|[0002](0002-rubric-canonical-model.md)|Accepted|冻结格式与计分制度，具体规则演进见 ADR-0003|
|[0003](0003-rubric-v2-simplified-scoring-model.md)|Accepted|评分表 2.0 精简计分模型、scoreCaps 与 1.0 只读兼容|
|[0004](0004-in-process-document-engine.md)|Accepted|进程内轻量文档解析引擎、原件预览与受控按页视觉渲染|

## 何时创建或修改

在改变存储边界、身份与权限模型、发布协议、核心依赖方向、部署形态或外部Provider抽象前，先阅读现有ADR。

- 已接受ADR不重写历史理由；决策改变时新增ADR并标记旧ADR被取代。
- 仅修正错别字、失效链接或事实错误时可以直接修改原ADR。
- ADR必须说明背景、决策、影响和重新评估条件，不记录完整实施步骤。

## 模板

```markdown
# ADR-NNNN：决策名称

- 状态：Proposed | Accepted | Superseded
- 日期：YYYY-MM-DD
- 取代：可选ADR编号

## 背景

## 决策

## 影响

## 重新评估条件
```

# 评分表与计分

[存储总览](../domain-and-storage.md) · [评分表路由](../../src/api/rubric-routes.ts) · [评分表服务](../../src/services/rubric-service.ts) · [版本回归](../../tests/rubric/rubric-versioning.test.ts) · [格式演进决策](../decisions/0003-rubric-v2-simplified-scoring-model.md)

## 设计会话

- 新建 Assignment 明确绑定课程。兼容旧客户端时，仅在 Workspace 恰有一门课程时允许省略 `courseId`。作业要求与参考资料至少有一项非空。
- `design-session.json` 保存已选制度和最近 40 条消息。后续轮次向模型提供最近四轮教师消息与可见回复。重进只恢复状态，已有草稿或冻结版本后不能改换加分、减分或混合制度。
- 咨询、审阅和解释只保存完成轮次的回复。明确请求创建或修改时才允许写草稿。服务端只转发固定阶段、受限工具摘要和 `reply_to_teacher` 的受限回复增量。原始模型输出、失败和中止轮次不写入会话。
- 正常工作台有[首次设置检查](../frontend.md#启动与导航)。无模型的服务测试可走人工草稿分支，不能据此推断用户可以跳过首次设置。

## 冻结与修订

1. 草稿写入携带 `expectedVersion`。冻结时对警告代码去重，同一代码确认一次，缺少或多余代码都拒绝。
2. 冻结生成带哈希的不可变 `rubric-vN.json` 并移除可编辑草稿。Markdown 用于阅读，批改绑定确切的冻结版本。
3. 修订从冻结版本复制并记录 `baseRubricVersion`。旧 [1.0 格式](../../src/schemas/rubric-v1.ts)只读兼容，修订时升级为 [2.0 草稿](../../src/schemas/rubric.ts)，原件保持不变。

## 计分边界

[共享规则引擎](../../src/schemas/rubric-engine.ts)决定允许的分值和步长，[批改契约](../../src/schemas/grading.ts)负责校验、聚合置信度和复核判定。改动时同时核对[规则测试](../../tests/rubric/rubric-schema.test.ts)和[复核试算](../../tests/grading/ui/decision-editor.test.tsx)。

- 按档定分须与所选档位一致。区间得分符合步长，程序按分值推导 `selectedLevelId`。允许区间时依证据给出具体分值，不能一律简化为零分或满分。
- 奖惩区分固定、按次和区间规则，逐条记录触发、金额、适用次数、依据及置信度。程序处理互斥组 `overlapGroup`、累计上限、重复扣分与条件封顶 `scoreCaps`。
- 结构化评分依据包含作业观察、对应标准和分值理由。行号、短引文和图片可作为佐证，须属于锁定的提交。教师修改后的当前评分理由与草稿分析分别保留，详见[正式结果发布](grading.md#正式结果发布)。
- [Agent 提示](../../src/agents/assignment-grader/agent.ts)要求逐项分析。服务端对主体项按 `evidenceRequired` 校验，对奖惩和封顶规则只在触发时要求必填证据。证据可选时允许保存草稿。非满分主体项、触发的减分或封顶规则、低置信度判断缺少证据，或任一项明确标记证据不足时，程序添加 `EVIDENCE_INSUFFICIENT` 复核原因，需教师确认。见[计分回归](../../tests/grading/services/grading-result.test.ts)。

## 删除保护

删除前二次确认。仍有引用的批改会话（含待清理记录）、正式批次或上传草稿时返回 `409 RUBRIC_IN_USE`。删除与新建会话、创建修订或上传草稿互斥。创建上传草稿前也要核对冻结版本。

没有引用后，删除整个受控 Assignment 目录，含参考资料、聊天、草稿和冻结版本。永久删除课程时先清理批改数据，再清理评分表。

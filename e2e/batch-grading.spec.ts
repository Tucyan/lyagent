import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

test("批量上传草稿与人工改分可恢复，正式成绩只导出已确认项", async ({ page, browser, workbench }) => {
  const title = "合成实验班第一次作业";
  const first = page.getByRole("row").filter({ hasText: "990001" });
  const second = page.getByRole("row").filter({ hasText: "990002" });
  const review = page.getByRole("button", { name: "进入复核" });

  await test.step("上传两份合成报告并从刷新后的草稿创建批次", async () => {
    await page.goto(`${workbench}/grading/batches`);
    await page.getByRole("combobox", { name: "批量评分标准" }).selectOption({
      label: "M5 合成报告评分表 · v1",
    });
    await page.getByLabel("批次名称").fill(title);
    await page.getByLabel("选择学生报告").setInputFiles([
      {
        name: "990001_合成甲_报告.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# 合成实验甲\n\n对照组包含三组观测。"),
      },
      {
        name: "990002_合成乙_报告.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# 合成实验乙\n\n实验组包含四组观测。"),
      },
    ]);
    await page.getByRole("button", { name: "下一步：上传并准备批次" }).click();
    const commit = page.getByRole("button", { name: "创建正式批次" });
    await expect(commit).toBeEnabled();
    await page.reload();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(first).toContainText("已就绪");
    await expect(second).toContainText("已就绪");
    const fresh = await browser.newPage();
    try {
      await fresh.goto(`${workbench}/grading/batches`);
      await fresh.getByLabel("恢复上传草稿").selectOption({ label: title + " · M5 合成报告评分表 v1" });
      await expect(fresh.getByRole("heading", { name: title })).toBeVisible();
      await expect(fresh.getByRole("button", { name: "创建正式批次" })).toBeEnabled();
    } finally {
      await fresh.close();
    }
    await commit.click();
  });

  await test.step("启动批改，修改第一份报告的分数并保存", async () => {
    await page.getByRole("button", { name: "启动批改" }).click();
    await expect(first).toContainText("8/10");
    await expect(second).toContainText("待复核");
    await first.getByRole("link").click();
    await expect(page.getByRole("heading", { name: "合成甲（990001）" })).toBeVisible();
    await review.click();
    await page.getByRole("button", { name: "修改评分结果" }).click();
    await page.getByRole("spinbutton", { name: /^得分/ }).fill("9");
    await page.getByLabel("修改备注（必填）").fill("已核对三组观测数据，补计一分。");
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(page.getByRole("button", { name: "修改评分结果" })).toBeVisible();
  });

  await test.step("重新进入复核工作台，核对保存的分数并正式确认", async () => {
    await page.reload();
    await expect(page.getByRole("region", { name: "评分概览" })).toContainText("9/10");
    await review.click();
    await page.getByRole("button", { name: "确认", exact: true }).click();
    await expect(page.getByText("成绩已人工确认，复核记录已保存")).toBeVisible();
    await page.getByRole("button", { name: "退出全屏" }).click();
    await page.getByRole("link", { name: "返回批量批改" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(first).toContainText("已人工确认");
    await expect(first).toContainText("9/10");
    await expect(second).toContainText("待复核");
  });

  await test.step("检查预览与实际 CSV 只包含已确认的改分结果", async () => {
    await page.getByRole("link", { name: "导出成绩" }).click();
    await expect(page.getByRole("radio", { name: "仅已确认成绩" })).toBeChecked();
    await expect(first).toContainText("合成甲");
    await expect(second).toHaveCount(0);
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "确认下载 CSV（1 条）" }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/\.csv$/i);
    const csv = await readFile(await download.path(), "utf8");
    const lines = csv.trim().split(/\r?\n/);
    expect(lines).toHaveLength(2);
    const columns = lines[0]!.split(",");
    const values = lines[1]!.split(",");
    expect(values[columns.indexOf("学生姓名")]).toBe("合成甲");
    expect(values[columns.indexOf("学号")]).toBe("990001");
    expect(values[columns.indexOf("总分")]).toBe("9");
  });

  await test.step("混合下载始终保留状态并跟随勾选更新提示", async () => {
    await page.getByRole("radio", { name: "含待复核汇总" }).click();
    const status = page.getByRole("checkbox", { name: "复核状态" });
    await expect(status).toBeChecked();
    await expect(status).toBeDisabled();
    await expect(page.getByText(/含 1 条待复核成绩/)).toBeVisible();
    const ready = page.waitForEvent("download");
    await page.getByRole("button", { name: "确认下载 CSV（2 条）" }).click();
    const file = await ready;
    expect(file.suggestedFilename()).toContain("含未确认成绩");
    const csv = await readFile(await file.path(), "utf8");
    expect(csv).toContain("复核状态");
    expect(csv).toContain("待复核");
    expect(csv).toContain("已确认");
    await second.getByRole("checkbox").uncheck();
    await expect(page.getByText(/含 0 条待复核成绩/)).toBeVisible();
    await page.getByRole("radio", { name: "仅已确认成绩" }).click();
    await expect(status).toBeEnabled();
    await expect(status).not.toBeChecked();
  });
});

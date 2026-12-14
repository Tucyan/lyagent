import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

test("新建评分表在导入参考资料前后均不产生横向滚动", async ({ page, workbench }) => {
  await page.goto(workbench + "/rubrics");
  const file = page.getByLabel("导入文件", { exact: true });
  await expect(file).toBeAttached();
  const widths = [1024, 1366, 1440];
  async function checkWidths() {
    for (const width of widths) {
      await page.setViewportSize({ width, height: 820 });
      await expect(page.locator("html")).toHaveJSProperty("scrollWidth", width);
    }
  }
  await checkWidths();
  await file.setInputFiles({
    name: "参考资料".repeat(24) + ".md",
    mimeType: "text/markdown",
    buffer: Buffer.from("合成评分要求"),
  });
  await expect(page.getByRole("combobox", { name: "资料类型" })).toBeVisible();
  await checkWidths();
});

test("预览评分表时删除操作不遮挡会话链接", async ({ page, workbench }) => {
  await page.setViewportSize({ width: 1024, height: 820 });
  await page.goto(workbench + "/rubrics");
  const link = page.getByRole("link", { name: /M5 合成报告评分表/ });
  await link.click();
  await expect(page.getByRole("combobox", { name: "选择预览版本" })).toBeVisible();
  await link.hover();
  const title = await link.boundingBox();
  const remove = await page.getByRole("button", { name: /删除评分会话/ }).boundingBox();
  expect(title!.x + title!.width).toBeLessThanOrEqual(remove!.x);
});

test("评分表全屏预览覆盖视口并支持细则展开收起且无横向溢出", async ({ page, workbench }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto(workbench + "/rubrics");
  await page.getByRole("link", { name: /M5 合成报告评分表/ }).click();
  await expect(page.getByRole("combobox", { name: "选择预览版本" })).toBeVisible();

  const panel = page.getByRole("complementary", { name: "评分表预览" });
  await page.getByRole("button", { name: "全屏预览" }).click();
  await expect(panel).toHaveClass(/fullscreen/);

  const box = await panel.boundingBox();
  expect(box).toEqual({ x: 0, y: 0, width: 1280, height: 820 });
  await expect(panel).toHaveCSS("z-index", "60");
  await expect(page.locator("html")).toHaveJSProperty("scrollWidth", 1280);

  const toggleAll = page.getByRole("button", { name: /展开全部细则|收起全部细则/ });
  await expect(toggleAll).toBeVisible();
  const levels = panel.locator(".rubric-preview-levels").first();
  if ((await toggleAll.textContent())?.includes("展开")) {
    await toggleAll.click();
  }
  await expect(levels).not.toHaveAttribute("hidden", "");
  await expect(panel.getByText("主要结构完整")).toBeVisible();

  await page.getByRole("button", { name: "收起全部细则" }).click();
  await expect(levels).toHaveAttribute("hidden", "");

  await page.getByRole("button", { name: "退出全屏" }).click();
  await expect(panel).not.toHaveClass(/fullscreen/);
});

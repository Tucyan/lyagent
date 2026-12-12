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

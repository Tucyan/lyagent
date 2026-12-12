import { readFile, writeFile } from "node:fs/promises";
import { parseAppConfigValue } from "../../src/config/app-config.js";

// Generate from empty input only. Never copy credentials or overrides from a workspace.
const { models, converter, webSearch } = parseAppConfigValue({});
const { pollIntervalMs, taskTimeoutSeconds, maxAttempts } = converter;
const example = {
  models,
  converter: { pollIntervalMs, taskTimeoutSeconds, maxAttempts },
  webSearch,
};
const filename = new URL("../../config.example.json", import.meta.url);
const expected = `${JSON.stringify(example, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const actual = await readFile(filename, "utf8");
  if (actual.replaceAll("\r\n", "\n") !== expected) {
    console.error("config.example.json 与默认配置不一致，请重新生成。");
    process.exitCode = 1;
  }
} else {
  await writeFile(filename, expected, "utf8");
}

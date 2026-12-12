import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { probeDdgs } from "../../src/services/ddgs-process-runner.js";
import { checkPorts, DevEnvironmentError, resolveDevEnvironment } from "./dev-environment.js";

function npmVersion(env: NodeJS.ProcessEnv): string {
  const version = /^npm\/(\d+\.\d+\.\d+)(?: |$)/.exec(env.npm_config_user_agent ?? "")?.[1];
  if (version) return version;
  const windows = process.platform === "win32";
  return execFileSync(windows ? "cmd.exe" : "npm", windows ? ["/d", "/c", "npm --version"] : ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    timeout: 5000,
  }).trim();
}

export function checkToolchain(node: string, npm: string) {
  const pin = readFileSync(".node-version", "utf8").trim();
  const release = JSON.parse(readFileSync("release-lock.json", "utf8"));
  const { engines } = JSON.parse(readFileSync("package.json", "utf8"));
  if (
    !/^\d+\.\d+\.\d+$/.test(pin) ||
    release.node?.version !== pin ||
    engines?.node !== `${pin.split(".")[0]}.x`
  ) {
    throw new DevEnvironmentError("请对齐 .node-version、release-lock.json 和 package.json 中的 Node 版本。");
  }
  if (node !== pin) throw new DevEnvironmentError(`Node 版本不符，请切换到 ${pin}。`);
  if (engines.npm !== "11.x" || !/^11\.\d+\.\d+$/.test(npm)) {
    throw new DevEnvironmentError("npm 版本不符，请使用 npm 11.x 并核对 package.json。");
  }
}

async function checkSQLite() {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(":memory:");
  try {
    if (db.prepare("SELECT 1").pluck().get() !== 1) throw new Error();
  } finally {
    db.close();
  }
}

export async function checkEnvironment(env: NodeJS.ProcessEnv, log: (message: string) => void = console.log) {
  let failed = false;
  async function required(name: string, run: () => Promise<string>, hint: string) {
    try {
      log(`[通过] ${name} ${await run()}`);
    } catch (error) {
      failed = true;
      log(`[失败] ${name} ${error instanceof DevEnvironmentError ? error.message : hint}`);
    }
  }
  await required(
    "Node / npm",
    async () => {
      const npm = npmVersion(env);
      checkToolchain(process.versions.node, npm);
      return `${process.versions.node} / ${npm}`;
    },
    "请核对 npm 命令和仓库版本文件。",
  );
  await required(
    "SQLite",
    async () => {
      await checkSQLite();
      return `better-sqlite3 内存查询正常，Node ABI ${process.versions.modules}`;
    },
    "请在锁定的 Node 版本下运行 npm rebuild better-sqlite3。",
  );
  await required(
    "MuPDF",
    async () => {
      const { Document } = await import("mupdf");
      if (typeof Document.openDocument !== "function") throw new Error();
      return "WASM 已加载";
    },
    "请运行 npm ci 并检查 WASM 文件。",
  );
  await required(
    "双端开发",
    async () => {
      const { ports } = resolveDevEnvironment(env);
      await checkPorts(ports);
      return `目录已隔离，端口 ${Object.values(ports).join(" / ")} 可用`;
    },
    "请核对开发目录及权限。",
  );
  log(
    (await probeDdgs())
      ? "[通过] DDGS 默认 Python 可导入搜索依赖，未发起网络请求。"
      : "[可选] DDGS 不可用，默认 Python 无法提供联网搜索。文档解析与离线答疑不受影响。",
  );
  return failed ? 1 : 0;
}

if (import.meta.main) process.exitCode = await checkEnvironment(process.env);

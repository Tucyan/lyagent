import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { DdgsRunner, DdgsSearchRequest } from "./ddgs-search-service.js";

export type DdgsProcessExecutor = (command: string, args: string[], input: string, timeoutMs: number) => Promise<string>;

function ddgsScript(): string {
  return path.resolve("scripts", "ddgs_search.py");
}

export async function probeDdgs(pythonCommand = "python", execute: DdgsProcessExecutor = runProcess): Promise<boolean> {
  try {
    const script = ddgsScript();
    if (!(await stat(script)).isFile()) return false;
    const output = await execute(pythonCommand, [script, "--probe"], "", 3_000);
    return output.trim() === "ddgs-ready";
  } catch {
    return false;
  }
}

export function createDdgsRunner(execute: DdgsProcessExecutor = runProcess, pythonCommand = "python"): DdgsRunner {
  const script = ddgsScript();
  return async (request: DdgsSearchRequest): Promise<unknown> => {
    const output = await execute(pythonCommand, [script], JSON.stringify(request), 30_000);
    try {
      return JSON.parse(output);
    } catch {
      throw new Error("DDGS helper returned invalid JSON");
    }
  };
}

function runProcess(command: string, args: string[], input: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const names = ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME", "LANG", "PYTHONPATH"];
    const env = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...env, PYTHONUTF8: "1" } });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("DDGS search timed out"));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error("DDGS helper failed"));
    });
    child.stdin.once("error", reject);
    child.stdin.end(input);
  });
}

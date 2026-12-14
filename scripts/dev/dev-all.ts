import { fork, type ChildProcess } from "node:child_process";
import { APP_RESTART_EXIT_CODE } from "../../src/launcher/supervisor.js";
import { checkPorts, DevEnvironmentError, resolveDevEnvironment } from "./dev-environment.js";

const roles = ["teacherApi", "studentApi", "teacherWeb", "studentWeb"] as const;
type Role = (typeof roles)[number];

export async function supervise(start: (role: Role) => ChildProcess, shutdown: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([shutdown, stop.signal]);
  async function run(role: Role): Promise<number> {
    while (!signal.aborted) {
      const child = start(role);
      let timer: NodeJS.Timeout | undefined;
      const terminate = () => {
        child.kill();
        timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      };
      signal.addEventListener("abort", terminate, { once: true });
      const code = await new Promise<number>((resolve) => {
        child.once("error", () => resolve(1));
        child.once("close", (status) => resolve(status ?? 1));
      });
      signal.removeEventListener("abort", terminate);
      clearTimeout(timer);
      if (signal.aborted) return 0;
      if (role !== "teacherApi" || code !== APP_RESTART_EXIT_CODE) return code || 1;
    }
    return 0;
  }
  const tasks = roles.map(run);
  try {
    return await Promise.race(tasks);
  } finally {
    stop.abort();
    await Promise.allSettled(tasks);
  }
}

export function buildRoleEnv(
  role: Role,
  baseEnv: NodeJS.ProcessEnv,
  resolved: ReturnType<typeof resolveDevEnvironment>,
): NodeJS.ProcessEnv {
  const { ports, localAppData, teacherRoot, studentRoot } = resolved;
  const env: NodeJS.ProcessEnv = { ...baseEnv, LOCALAPPDATA: localAppData };
  delete env.PORT;
  for (const key of Object.keys(env)) {
    if (role !== "studentApi" && /^STUDENT_/i.test(key)) delete env[key];
    if (role !== "teacherApi" && /^COURSE_AGENT_/i.test(key)) delete env[key];
  }
  if (role === "teacherApi") {
    return {
      ...env,
      PORT: String(ports.teacherApi),
      COURSE_AGENT_API_PORT: String(ports.teacherApi),
      COURSE_AGENT_WORKSPACE: teacherRoot,
      COURSE_AGENT_ORIGIN: `http://127.0.0.1:${ports.teacherApi}`,
    };
  }
  if (role === "studentApi") {
    return {
      ...env,
      STUDENT_HOST: "127.0.0.1",
      STUDENT_PORT: String(ports.studentApi),
      STUDENT_WORKSPACE_ROOT: studentRoot,
      STUDENT_PUBLIC_ORIGIN: `http://127.0.0.1:${ports.studentApi}`,
    };
  }
  if (role === "teacherWeb") {
    return {
      ...env,
      PORT: String(ports.teacherApi),
      COURSE_AGENT_API_PORT: String(ports.teacherApi),
      COURSE_AGENT_WEB_PORT: String(ports.teacherWeb),
    };
  }
  return {
    ...env,
    STUDENT_PORT: String(ports.studentApi),
    STUDENT_WEB_PORT: String(ports.studentWeb),
  };
}

async function startAll() {
  const resolved = resolveDevEnvironment(process.env);
  await checkPorts(resolved.ports);
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.once(signal, () => controller.abort());
  }
  return supervise((role) => {
    return fork(import.meta.filename, [role], {
      execArgv: ["--import", "tsx"],
      env: buildRoleEnv(role, process.env, resolved),
    });
  }, controller.signal);
}

async function runChild(role: string) {
  // IPC also closes when Windows terminates the parent without delivering a signal.
  process.once("disconnect", () => process.exit(1));
  if (role === "teacherApi") return import("../../src/dev.js");
  if (role === "studentApi") return import("../../src/student-main.js");
  if (role !== "teacherWeb" && role !== "studentWeb") throw new Error();
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: role === "teacherWeb" ? "web/vite.config.ts" : "web-student/vite.config.ts",
    server: { host: "127.0.0.1", strictPort: true },
  });
  await server.listen();
  server.printUrls();
}

if (import.meta.main) {
  try {
    if (process.send && process.argv[2]) await runChild(process.argv[2]);
    else process.exitCode = await startAll();
  } catch (error) {
    console.error(
      error instanceof DevEnvironmentError ? error.message : "双端开发服务启动失败。请检查目录、端口和环境配置。",
    );
    process.exit(1);
  }
}

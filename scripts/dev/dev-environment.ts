import { lstatSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveApiPort } from "../../src/config/api-port.js";
import { PortReservation } from "../../src/launcher/supervisor.js";

export class DevEnvironmentError extends Error {}

function port(name: string, value: string): number {
  try {
    return resolveApiPort({ PORT: value });
  } catch {
    throw new DevEnvironmentError(`${name} 端口必须是 1–65535 的十进制整数。`);
  }
}

// Resolve junctions in the existing prefix without creating a workspace during preflight.
function canonicalDirectory(directory: string): string {
  let parent = directory;
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = path.dirname(parent);
    if (parent === next) throw new DevEnvironmentError("找不到开发目录所在的文件系统。");
    parent = next;
  }
  if (!statSync(parent).isDirectory()) throw new DevEnvironmentError("开发目录不能指向文件。");
  return path.join(realpathSync.native(parent), path.relative(parent, directory));
}

function contains(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function validateRoots(teacher: string, student: string, repo: string) {
  for (const root of [teacher, student]) {
    if (contains(repo, root) || contains(root, repo)) {
      throw new DevEnvironmentError("开发目录必须在仓库外，且不能包含仓库。");
    }
  }
  if (contains(teacher, student) || contains(student, teacher)) {
    throw new DevEnvironmentError("教师和学生的开发目录不能相同或互相包含。");
  }
}

export function resolveDevEnvironment(env: NodeJS.ProcessEnv) {
  const ports = {
    teacherApi: port(
      env.PORT === undefined ? "COURSE_AGENT_API_PORT" : "PORT",
      env.PORT ?? env.COURSE_AGENT_API_PORT ?? "3010",
    ),
    studentApi: port("STUDENT_PORT", env.STUDENT_PORT ?? "3011"),
    teacherWeb: port("COURSE_AGENT_WEB_PORT", env.COURSE_AGENT_WEB_PORT ?? "5173"),
    studentWeb: port("STUDENT_WEB_PORT", env.STUDENT_WEB_PORT ?? "5174"),
  };
  if (new Set(Object.values(ports)).size !== 4) {
    throw new DevEnvironmentError("教师、学生 API 和页面的四个端口必须互不相同。");
  }

  const localAppData = path.resolve(env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"));
  const base = path.join(localAppData, "CourseAgent", "dev");
  const teacher = path.resolve(env.COURSE_AGENT_WORKSPACE?.trim() || path.join(base, "teacher"));
  const student = path.resolve(env.STUDENT_WORKSPACE_ROOT?.trim() || path.join(base, "student"));
  validateRoots(teacher, student, process.cwd());
  const teacherRoot = canonicalDirectory(teacher);
  const studentRoot = canonicalDirectory(student);
  validateRoots(teacherRoot, studentRoot, realpathSync.native(process.cwd()));
  return { ports, localAppData, teacherRoot, studentRoot };
}

export async function checkPorts(ports: ReturnType<typeof resolveDevEnvironment>["ports"]) {
  for (const [role, number] of Object.entries(ports)) {
    try {
      const reservation = await PortReservation.acquire([number]);
      await reservation.release();
    } catch {
      throw new DevEnvironmentError(`${role} 端口 127.0.0.1:${number} 被占用或不可用。`);
    }
  }
}

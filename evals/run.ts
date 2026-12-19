import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import fg from "fast-glob";
import { samples, rubric } from "./fixtures/course.js";
import { readConsensus } from "./review.js";
import { profile } from "./provider.js";
import { runSuite } from "./runner.js";

const baselineVersion = "v4";

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function fingerprint(patterns: string[]) {
  const files = fg.sync(patterns).sort();
  if (!files.length) throw Error("no sources");
  return digest(
    JSON.stringify(files.map((file) => [file, digest(readFileSync(file, "utf8").replaceAll("\r\n", "\n"))])),
  );
}
function git(...args: string[]) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function prepareReview(fixtures: string) {
  mkdirSync("evals/private", { recursive: true });
  const rows = samples.map(({ id }) => ({
    id,
    a: [null, null],
    b: [null, null],
    scores: [null, null],
    ranges: [
      [null, null],
      [null, null],
    ],
    review: null,
  }));
  const packet = { fixtures, rubric, samples: samples.map(({ id, lines }) => ({ id, lines })) };
  const sheet = { fixtures, reviewers: ["", ""], rows };
  for (const [name, data] of Object.entries({ packet, template: sheet })) {
    writeFileSync("evals/private/" + name + ".json", JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  }
  console.log("已生成 evals/private/packet.json 和 template.json，未写入教师分数。");
}

async function main() {
  const [mode, review, ...extra] = process.argv.slice(2);
  const real = mode === "real";
  if (
    !mode ||
    !["offline", "real", "review", "fingerprints"].includes(mode) ||
    extra.length ||
    (review !== undefined && (!real || review !== "--reviewed"))
  )
    throw Error("unknown options");
  if (real && (process.env.RUN_REAL_AI !== "1" || !process.env.DEEPSEEK_API_KEY)) {
    console.error("真实评测需要 RUN_REAL_AI=1 和 DEEPSEEK_API_KEY。未发起调用。");
    process.exitCode = 2;
    return;
  }
  const pins = {
    fixtures: fingerprint(["evals/fixtures/*.ts"]),
    prompts: fingerprint([
      "src/agents/{assignment-grader,rubric-designer,course-qa}/agent.ts",
      "src/tools/{grading,knowledge,rubric}/**/*.ts",
      "src/schemas/{criterion-points,deduction-review,grading,rubric-engine}.ts",
    ]),
    evaluator: fingerprint(["evals/*.ts"]),
    dependencies: fingerprint(["package-lock.json"]),
    profile,
  };
  if (mode === "fingerprints") {
    console.log(JSON.stringify(pins, null, 2));
    return;
  }
  const baseline = JSON.parse(readFileSync(`evals/baselines/${baselineVersion}.json`, "utf8"));
  if (!isDeepStrictEqual(baseline.pins, pins)) {
    console.error(`评测输入与 ${baselineVersion} 不一致。请运行 npm run eval:fingerprints 核对变更。`);
    process.exitCode = 2;
    return;
  }
  if (mode === "review") return prepareReview(pins.fixtures);
  const raw = review ? readFileSync("evals/private/consensus.json", "utf8") : undefined;
  const refs = raw !== undefined ? readConsensus(JSON.parse(raw), pins.fixtures) : undefined;
  const timestamp = new Date().toISOString();
  const state = git("status", "--porcelain");
  const version = {
    commit: git("rev-parse", "HEAD"),
    dirty: state === null ? null : Boolean(state),
    source: fingerprint(["src/**/*.ts"]),
  };
  const outcome = await runSuite(real, refs);
  const { qa, grading } = outcome;
  const observed = {
    answerable: qa.answerable,
    citations: qa.citations,
    insufficient: qa.insufficient,
    samples: grading.samples,
    attempts: grading.count,
    mae: grading.mae,
    inRange: grading.inRange,
    auto: grading.auto,
    falseAuto: grading.falseAuto,
    maxSpread: grading.maxSpread,
    externalCalls: outcome.calls,
    replayed: outcome.replayed,
  };
  const matches = real ? null : isDeepStrictEqual(observed, baseline.offline);
  const passed = outcome.passed && matches !== false;
  const report = {
    ...outcome,
    passed,
    mode,
    model: real ? profile.model : "course-replay",
    baseline: baselineVersion,
    matches,
    reference: raw ? "teacher-supplied" : "synthetic",
    reviewHash: raw ? digest(raw) : null,
    acceptance: "pending",
    timestamp,
    version,
    pins,
    environment: { node: process.version, platform: process.platform, arch: process.arch },
  };
  mkdirSync("evals/reports", { recursive: true });
  const file = "evals/reports/" + mode + "-" + timestamp.replaceAll(":", "-") + "-" + randomUUID() + ".json";
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(
    JSON.stringify({
      file,
      passed,
      mode,
      reference: report.reference,
      matches,
      ...observed,
      failures: outcome.failures,
      p50Ms: grading.p50Ms,
      p95Ms: grading.p95Ms,
      estimatedUsd: outcome.estimatedUsd,
    }),
  );
  if (!passed) process.exitCode = 1;
}
main().catch(() => {
  console.error("评测未完成。请核对基线、运行参数、本地教师记录及目录权限。未输出原始错误或正文。");
  process.exitCode = 2;
});

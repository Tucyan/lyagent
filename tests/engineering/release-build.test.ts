import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

async function text(relativePath: string): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

describe("Windows release inputs", () => {
  it("pins the bundled Node runtime with a complete SHA-256 lock and no Python/Docling dependencies", async () => {
    const lock = JSON.parse(await text("release-lock.json")) as {
      platform: string;
      architecture: string;
      node: { version: string; url: string; sha256: string };
    } & Record<string, unknown>;

    expect(lock).toMatchObject({
      platform: "win32",
      architecture: "x64",
      node: { version: "24.11.1", sha256: "5355ae6d7c49eddcfde7d34ac3486820600a831bf81dc3bdca5c8db6a9bb0e76" },
    });
    expect(lock).not.toHaveProperty("python");
    expect(lock).not.toHaveProperty("docling");
    expect(lock).not.toHaveProperty("doclingServe");
    expect(lock.node.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(new URL(lock.node.url).protocol).toBe("https:");
  });
});

describe("Windows release builder", () => {
  it("builds a single lightweight Node-only package with verified downloads and bundled WASM check", async () => {
    const script = await text("scripts/release/build-release.ps1");
    expect(script).toContain("[string]$CacheRoot");
    expect(script).toContain("[string]$OutputRoot");
    expect(script).toContain(".part");
    expect(script).toMatch(/Get-FileHash|Security.Cryptography.SHA256/);
    expect(script).not.toContain("$Size.Value");
    expect(script).toContain("Move-Item");
    expect(script).toContain("$inner = @(Get-ChildItem -LiteralPath $temporary -Directory)");
    expect(script).toContain("bundle-teacher.mjs");
    expect(script).not.toMatch(/--omit=dev|prebuild-install|Copy-Directory \$NodeRuntime/);
    expect(script).toContain("Test-LocalDocumentEngine");
    expect(script).not.toMatch(/docling|python\.exe|Initialize-PythonRuntime/i);
  });

  it("stages a compact teacher runtime that can open SQLite and load MuPDF outside the checkout", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "teacher bundle-"));
    try {
      execFileSync(process.execPath, ["scripts/release/bundle-teacher.mjs", directory], { cwd: root });
      const files = await readdir(directory, { recursive: true });
      expect(files.length).toBeLessThan(65);
      expect(files).toContain(path.join("dist", "src", "launcher.js"));
      expect(files).toContain(path.join("dist", "src", "main.js"));
      expect(files).toContain("DEPENDENCY-NOTICES.txt");
      expect(files.some((file) => /\.map$|\.d\.ts$|\.br$/.test(file))).toBe(false);
      const probe = `
        import Database from 'better-sqlite3';
        import * as mupdf from 'mupdf';
        const db = new Database(':memory:');
        console.log(db.prepare('select 42').pluck().get(), typeof mupdf.Document.openDocument);
        db.close();
      `;
      expect(
        execFileSync(process.execPath, ["--no-global-search-paths", "--input-type=module", "-e", probe], {
          cwd: directory,
          encoding: "utf8",
        }).trim(),
      ).toBe("42 function");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("stages runtime inputs and emits manifests, archive hashes, and engine metadata", async () => {
    const script = await text("scripts/release/build-release.ps1");
    expect(script).toContain("release-manifest.json");
    expect(script).toContain("SHA256SUMS.txt");
    expect(script).not.toContain("Write-PackageHashes");
    expect(script).toContain("THIRD_PARTY_NOTICES.md");
    expect(script).toContain('documentEngine = "mupdf+fflate"');
    expect(script).toContain("New-DeterministicZip");
    expect(script).toContain("LastWriteTime = $fixedTimestamp");
    expect(script).toContain("Assert-PackageIsClean");
    expect(script).toMatch(/\$segments -notcontains "node_modules"/);
    expect(script).toContain(
      'if ($segments[0] -eq "app" -and $segments -notcontains "node_modules" -and $forbiddenSegments',
    );
    expect(script).toMatch(/workspace|logs|api.?key|secrets/i);
  });

  it("checks the bundled Node ABI against better-sqlite3 with the bundled executable", async () => {
    const build = await text("scripts/release/build-release.ps1");
    expect(build).toContain("better-sqlite3");
    expect(build).toContain("process.versions.modules");
    expect(build).toContain("node.exe");
    expect(build).toContain('Push-Location (Join-Path $PackageRoot "app")');
  });

  it("verifies only the archive hash without extracting or scanning package files", async () => {
    const script = await text("scripts/release/verify-release.ps1");
    expect(script).toContain("SHA256SUMS.txt");
    expect(script).toMatch(/Get-FileHash|Security.Cryptography.SHA256/);
    expect(script).not.toContain("VerifyAndExtract");
    expect(script).not.toContain("ZipArchive");
    expect(script).not.toContain("Expand-Archive");
    expect(script).not.toContain("-Recurse");
    expect(script).not.toMatch(/Get-Content\s+.*(?:secret|api.?key)/i);
  });

  it.skipIf(process.platform !== "win32")(
    "accepts a matching external checksum and rejects a changed archive or missing checksum",
    async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "release-archive-hash-"));
      try {
        const archive = path.join(directory, "course-agent-v0.1.0-win-x64.zip");
        const bytes = Buffer.from("archive hash only; contents must not be opened");
        await writeFile(archive, bytes);
        const sums = path.join(directory, "SHA256SUMS.txt");
        await writeFile(sums, `${createHash("sha256").update(bytes).digest("hex")}  ${path.basename(archive)}\n`);
        const verify = (explicit = true) =>
          execFileSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              path.join(root, "scripts/release/verify-release.ps1"),
              "-ReleaseRoot",
              directory,
              ...(explicit ? ["-PackagePath", archive] : []),
            ],
            { stdio: "pipe", timeout: 15_000 },
          ).toString();
        expect(verify()).toContain("Archive SHA-256 verified");
        expect(verify(false)).toContain("Archive SHA-256 verified");
        await writeFile(archive, "changed archive");
        expect(verify).toThrow();
        await rm(sums);
        expect(verify).toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    25_000,
  ); // Four separate Windows PowerShell launches can exceed Vitest’s default budget.
});

describe("release launcher", () => {
  it("quotes the package-relative runtime paths and checks Node + app entry", async () => {
    const bat = await text("start-course-agent.bat");
    expect(bat).toContain('"%~dp0runtime\\node\\node.exe"');
    expect(bat).toContain('"%~dp0app\\dist\\src\\launcher.js"');
    expect(bat).not.toMatch(/python|docling/i);
    expect(bat).not.toMatch(/\bcd\b/i);
  });

  it("exposes the release command through npm", async () => {
    const pkg = JSON.parse(await text("package.json")) as { scripts: Record<string, string> };
    const command = pkg.scripts["release:win"];
    expect(command).toBe("powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/build-release.ps1");
    if (!command) throw new Error("release:win script is missing");
    expect(createHash("sha256").update(command).digest("hex")).toHaveLength(64);
  });
});

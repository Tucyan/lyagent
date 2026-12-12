import { useTempDirs } from "../support/workspace.js";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { defaultSecretRoot, FileCredentialStore, WindowsDpapiProtector, type SecretProtector } from "../../src/config/credential-store.js";
import { resolveWorkspaceIdentity } from "../../src/config/workspace-identity.js";

const tempDir = useTempDirs();
const fakeProtector: SecretProtector = {
  protect: async (plaintext) => Buffer.from(`protected:${plaintext.toString("base64")}`),
  unprotect: async (ciphertext) => Buffer.from(ciphertext.toString().slice("protected:".length), "base64"),
};

it("stores provider keys outside the workspace without plaintext", async () => {
  const secretRoot = await tempDir("course-agent-secrets-");
  const store = new FileCredentialStore(secretRoot, fakeProtector);
  await store.setApiKey("primary/provider", "top-secret-key");

  await expect(store.getApiKey("primary/provider")).resolves.toBe("top-secret-key");
  const [storedFile] = await readdir(secretRoot);
  const disk = await readFile(path.join(secretRoot, storedFile!));
  expect(disk.toString()).not.toContain("top-secret-key");
  await expect(store.listProviderIds()).resolves.toEqual(["primary/provider"]);
});

it("supports deleting a provider key", async () => {
  const secretRoot = await tempDir("course-agent-secrets-");
  const store = new FileCredentialStore(secretRoot, fakeProtector);
  await store.setApiKey("vision", "vision-secret");
  await store.deleteApiKey("vision");
  await expect(store.getApiKey("vision")).resolves.toBeUndefined();
});

it("isolates credential directories by canonical workspace identity", async () => {
  const localAppData = await tempDir("course-agent-local-app-data-");
  const workspaceA = await tempDir("course-agent-workspace-a-");
  const workspaceB = await tempDir("course-agent-workspace-b-");
  const identityA = await resolveWorkspaceIdentity(workspaceA);
  const identityB = await resolveWorkspaceIdentity(workspaceB);
  const storeA = new FileCredentialStore(defaultSecretRoot(identityA.hash, localAppData), fakeProtector);
  const storeB = new FileCredentialStore(defaultSecretRoot(identityB.hash, localAppData), fakeProtector);
  await storeA.setApiKey("shared", "workspace-a-key");
  await storeB.setApiKey("shared", "workspace-b-key");
  await expect(storeA.getApiKey("shared")).resolves.toBe("workspace-a-key");
  await expect(storeB.getApiKey("shared")).resolves.toBe("workspace-b-key");
  expect(defaultSecretRoot(identityA.hash, localAppData)).not.toBe(defaultSecretRoot(identityB.hash, localAppData));
});

it.runIf(process.platform === "win32")("round-trips a value with Windows CurrentUser DPAPI", async () => {
  const protector = new WindowsDpapiProtector();
  const ciphertext = await protector.protect(Buffer.from("dpapi-roundtrip-test"));
  expect(ciphertext.toString()).not.toContain("dpapi-roundtrip-test");
  await expect(protector.unprotect(ciphertext)).resolves.toEqual(Buffer.from("dpapi-roundtrip-test"));
});

it.runIf(process.platform === "win32")("uses Windows DPAPI without inheriting PATH", async () => {
  const previousPath = process.env.Path;
  const previousUpperPath = process.env.PATH;
  delete process.env.Path;
  delete process.env.PATH;
  try {
    const protector = new WindowsDpapiProtector();
    const ciphertext = await protector.protect(Buffer.from("dpapi-no-path-test"));
    await expect(protector.unprotect(ciphertext)).resolves.toEqual(Buffer.from("dpapi-no-path-test"));
  } finally {
    if (previousPath !== undefined) process.env.Path = previousPath;
    if (previousUpperPath !== undefined) process.env.PATH = previousUpperPath;
  }
});

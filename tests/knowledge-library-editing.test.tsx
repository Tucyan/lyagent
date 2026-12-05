// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { KnowledgeLibraryPage } from "../web/src/pages/KnowledgeLibraryPage.js";

let root: Root | undefined;
let container: HTMLDivElement;
const courseUrl = "/api/courses/course-one";
const draftUrl = `${courseUrl}/imports/draft-one`;
const tree = [{ path: "first.md", title: "第一份" }, { path: "second.md", title: "第二份" }];

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  if (typeof window.localStorage?.removeItem === "function") {
    window.localStorage.removeItem("knowledge-draft-view-mode");
    window.localStorage.removeItem("knowledge-tree-collapsed");
  }
});

async function mountDraftWorkspace() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    switch (url) {
      case "/api/courses": return Response.json([{ id: "course-one", name: "合成课程" }]);
      case "/api/system/student-sync": return Response.json({ configured: false });
      case "/api/system/runtime": return Response.json({ converter: { status: "ready" } });
      case `${courseUrl}/releases`: return Response.json([]);
      case `${courseUrl}/active`: return Response.json(null);
      case `${courseUrl}/drafts`: return Response.json([{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }]);
      case `${draftUrl}/tree`: return init?.method === "PATCH"
        ? Response.json({ version: 2, manifestHash: "two", tree: [tree[0]] })
        : Response.json({ version: 1, manifestHash: "one", tree });
      case `${draftUrl}/content?path=first.md`: return Response.json({ content: "# 已保存" });
      case `${courseUrl}/imports`: return Response.json({ message: "暂时无法导入" }, { status: 503 });
      default: throw new Error(`Unexpected API request: ${url}`);
    }
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));
  return fetchMock;
}

async function click(text: string, scope: ParentNode = document) {
  const button = [...scope.querySelectorAll("button")].find((item) => {
    const normalized = item.textContent?.trim() ?? "";
    return normalized.startsWith(text) || normalized.includes(text);
  });
  expect(button, `Expected button matching "${text}"`).toBeDefined();
  await act(async () => button?.click());
}

async function enter(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  expect(element).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function selectValue(element: HTMLSelectElement, value: string) {
  expect(element).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("auto-lands on draft editor and keeps unsaved text when a different file is deleted", async () => {
  await mountDraftWorkspace();
  const editor = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')!;
  expect(editor()).not.toBeNull();
  await enter(editor(), "# 未保存的草稿");
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="管理 第二份"]')?.click());
  await click("删除文件");
  await click("删除文件", document.querySelector('[role="dialog"]')!);
  expect(container.textContent).not.toContain("第二份");
  expect(editor().value).toBe("# 未保存的草稿");
});

it("keeps the new document form and its contents on import failure", async () => {
  const fetchMock = await mountDraftWorkspace();
  await click("＋ 新建文档", container);
  const dialog = () => document.querySelector('[aria-labelledby="new-doc-modal-title"]');
  await enter(dialog()!.querySelector("input")!, "新讲义.md");
  await enter(dialog()!.querySelector("textarea")!, "# 还未保存的新讲义");
  await selectValue(dialog()!.querySelector<HTMLSelectElement>('select[aria-label="导入目标"]')!, "new");
  await click("导入为草稿", dialog()!);
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${courseUrl}/imports` && init?.method === "POST")).toBe(true);
  expect(dialog()?.querySelector("input")?.value).toBe("新讲义.md");
  expect(dialog()?.querySelector("textarea")?.value).toBe("# 还未保存的新讲义");
});

it("selects ?path= document, appends to current draft, and deletes draft from menu", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one&path=second.md");
  let drafts = [{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }];
  let currentTree = [...tree];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json(drafts);
    if (url === `${draftUrl}/tree`) return Response.json({ version: 1, manifestHash: "one", tree: currentTree });
    if (url === `${draftUrl}/content?path=second.md`) return Response.json({ content: "# 第二份内容" });
    if (url === `${draftUrl}/content?path=first.md`) return Response.json({ content: "# 第一份内容" });
    if (url === `${draftUrl}/content?path=third.md`) return Response.json({ content: "# 第三份" });
    if (url === `${draftUrl}/files` && init?.method === "POST") {
      currentTree = [...currentTree, { path: "third.md", title: "第三份" }];
      return Response.json({ draftId: "draft-one", version: 2, manifestHash: "three", tree: currentTree });
    }
    if (url === draftUrl && init?.method === "DELETE") {
      drafts = [];
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));
  expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')?.value).toBe("# 第二份内容");

  await click("＋ 新建文档", container);
  const dialog = document.querySelector('[aria-labelledby="new-doc-modal-title"]')!;
  await enter(dialog.querySelector("input")!, "third.md");
  await enter(dialog.querySelector("textarea")!, "# 第三份");
  await click("追加到当前草稿", dialog);
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${draftUrl}/files` && init?.method === "POST")).toBe(true);
  expect(container.textContent).toContain("第三份");

  await click("草稿选项", container);
  await click("删除草稿", container);
  await click("删除草稿", document.querySelector('[role="dialog"]')!);
  expect(fetchMock.mock.calls.some(([url, init]) => url === draftUrl && init?.method === "DELETE")).toBe(true);
});

it("preserves edits typed while waiting for PDF conversion before completing append", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  let resolveConversion!: (res: Response) => void;
  const conversionPending = new Promise<Response>((resolve) => { resolveConversion = resolve; });
  let patchedContent = "";
  let currentTree = [...tree];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json([{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }]);
    if (url === `${draftUrl}/tree`) return Response.json({ version: 1, manifestHash: "one", tree: currentTree });
    if (url === `${draftUrl}/content?path=first.md`) return Response.json({ content: "# 初始正文" });
    if (url === `${draftUrl}/content?path=second.md`) return Response.json({ content: "# 第二份" });
    if (url === `${draftUrl}/content?path=extra.md`) return Response.json({ content: "# 追加文档" });
    if (url === `${courseUrl}/convert-documents` && init?.method === "POST") return conversionPending;
    if (url === `${draftUrl}/content` && init?.method === "PATCH") {
      patchedContent = (JSON.parse(String(init.body)) as { content: string }).content;
      return Response.json({ version: 2, manifestHash: "two", tree: currentTree });
    }
    if (url === `${draftUrl}/files` && init?.method === "POST") {
      currentTree = [...currentTree, { path: "extra.md", title: "追加文档" }];
      return Response.json({ version: 3, manifestHash: "three", tree: currentTree });
    }
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  const fileInputs = container.querySelectorAll<HTMLInputElement>('input[type="file"]');
  const appendFileInput = fileInputs[1]!;
  const pdfFile = new File(["%PDF-1.4\n"], "extra.pdf", { type: "application/pdf" });
  let uploadPromise!: Promise<void>;
  await act(async () => {
    Object.defineProperty(appendFileInput, "files", { value: [pdfFile], configurable: true });
    uploadPromise = (async () => {
      appendFileInput.dispatchEvent(new Event("change", { bubbles: true }));
    })();
  });

  const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')!;
  await enter(editor, "# 转换等待期间继续编辑的内容");

  await act(async () => {
    resolveConversion(Response.json({ files: [{ relativePath: "extra.md", content: "# 追加文档" }] }));
    await uploadPromise;
  });

  expect(patchedContent).toBe("# 转换等待期间继续编辑的内容");
});

it("shows 3-step onboarding for an empty course with converter status", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "空课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "unavailable" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json([]);
    throw new Error(`Unexpected API request: ${url}`);
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  expect(container.textContent).toContain("导入讲义");
  expect(container.textContent).toContain("核对排版");
  expect(container.textContent).toContain("发布生效");
  expect(container.textContent).toContain("内置文档解析引擎");
});

it("defaults to revise-and-append when adding a document to an active release so existing materials are preserved", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  const activeRelease = { id: "rel-1", createdAt: "2026-11-28T00:00:00.000Z", manifestHash: "h1" };
  let drafts: Array<{ id: string; draftVersion: number; manifestHash: string; status: string; baseReleaseId?: string }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([activeRelease]);
    if (url === `${courseUrl}/active`) return Response.json(activeRelease);
    if (url === `${courseUrl}/drafts`) return Response.json(drafts);
    if (url === `${courseUrl}/releases/rel-1/tree`) return Response.json([tree[0]]);
    if (url === `${courseUrl}/releases/rel-1/content?path=first.md`) return Response.json({ content: "# 原版讲义" });
    if (url === `${courseUrl}/releases/rel-1/revisions` && init?.method === "POST") {
      drafts = [{ id: "rev-1", draftVersion: 1, manifestHash: "h1", status: "ready", baseReleaseId: "rel-1" }];
      return Response.json(drafts[0], { status: 201 });
    }
    if (url === `${courseUrl}/imports/rev-1/files` && init?.method === "POST") {
      return Response.json({
        version: 2,
        manifestHash: "h2",
        tree: [tree[0], { path: "week2.md", title: "第二周" }],
      });
    }
    if (url === `${courseUrl}/imports/rev-1/content?path=week2.md`) return Response.json({ content: "# 第二周" });
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  await click("+ 添加资料", container);
  const dialog = document.querySelector('[aria-labelledby="new-doc-modal-title"]')!;
  await click("在线新建文档", dialog);
  await enter(dialog.querySelector("input")!, "week2.md");
  await enter(dialog.querySelector("textarea")!, "# 第二周");
  await click("基于 v1 追加到草稿", dialog);

  expect(fetchMock.mock.calls.some(([url, init]) => url === `${courseUrl}/releases/rel-1/revisions` && init?.method === "POST")).toBe(true);
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${courseUrl}/imports/rev-1/files` && init?.method === "POST")).toBe(true);
  expect(container.textContent).toContain("第一份");
  expect(container.textContent).toContain("第二周");
});

it("supports draft view mode switching and displays post-publish QA link after publishing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  let releases: Array<{ id: string; createdAt: string; manifestHash: string }> = [];
  let active: { id: string; createdAt: string; manifestHash: string } | null = null;
  let drafts = [{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }];

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json(releases);
    if (url === `${courseUrl}/active`) return Response.json(active);
    if (url === `${courseUrl}/drafts`) return Response.json(drafts);
    if (url === `${draftUrl}/tree`) return Response.json({ version: 1, manifestHash: "one", tree });
    if (url === `${draftUrl}/content?path=first.md`) return Response.json({ content: "# 第一份" });
    if (url === `${draftUrl}/publish` && init?.method === "POST") {
      const rel = { id: "rel-new", createdAt: "2026-12-01T00:00:00.000Z", manifestHash: "one" };
      releases = [rel];
      active = rel;
      drafts = [];
      return Response.json(rel, { status: 201 });
    }
    if (url === `${courseUrl}/releases/rel-new/tree`) return Response.json(tree);
    if (url === `${courseUrl}/releases/rel-new/content?path=first.md`) return Response.json({ content: "# 第一份" });
    throw new Error(`Unexpected API request: ${url}`);
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  await click("仅预览", container);
  expect(container.querySelector('textarea[aria-label="Markdown 源文"]')).toBeNull();
  await click("仅源码", container);
  expect(container.querySelector('textarea[aria-label="Markdown 源文"]')).not.toBeNull();
  await click("对照", container);

  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="收起资料目录"]')?.click());
  expect(container.querySelector(".kl-browser.is-tree-collapsed")).not.toBeNull();
  expect(container.querySelector('input[aria-label="查找草稿"]')).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="展开资料目录"]')?.click());
  expect(container.querySelector(".kl-browser.is-tree-collapsed")).toBeNull();
  expect(container.querySelector('input[aria-label="查找草稿"]')).not.toBeNull();

  await click("发布并生效", container);
  const confirmDialog = document.querySelector('[role="dialog"]')!;
  expect(confirmDialog.textContent).toContain("共包含 2 篇课程资料");
  await click("确认发布", confirmDialog);

  const qaLink = container.querySelector<HTMLAnchorElement>('a[href="/qa?course=course-one"]');
  expect(qaLink).not.toBeNull();
  expect(qaLink?.textContent).toContain("前往课程答疑测试");
});

it("blocks draft rename without .md suffix inline without closing the modal or firing PATCH", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  let currentTree = [...tree];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json([{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }]);
    if (url === `${draftUrl}/tree` && init?.method === "PATCH") {
      currentTree = [{ path: "renamed.md", title: "第一份" }, tree[1]!];
      return Response.json({ version: 2, manifestHash: "two", tree: currentTree });
    }
    if (url === `${draftUrl}/tree`) return Response.json({ version: 1, manifestHash: "one", tree: currentTree });
    if (url === `${draftUrl}/content?path=first.md`) return Response.json({ content: "# 第一份" });
    if (url === `${draftUrl}/content?path=renamed.md`) return Response.json({ content: "# 第一份" });
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="管理 第一份"]')?.click());
  await click("重命名");
  const dialog = () => document.querySelector('[role="dialog"]')!;
  expect(dialog()).not.toBeNull();

  await enter(dialog().querySelector("input")!, "renamed");
  await click("保存", dialog());
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${draftUrl}/tree` && init?.method === "PATCH")).toBe(false);
  expect(dialog()).not.toBeNull();
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(".md");

  await enter(dialog().querySelector("input")!, "renamed.md");
  await click("保存", dialog());
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${draftUrl}/tree` && init?.method === "PATCH")).toBe(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.textContent).toContain("renamed.md");
});

it("keeps rename modal open with an inline error when the server rejects a tree operation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json([{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }]);
    if (url === `${draftUrl}/tree` && init?.method === "PATCH") {
      return Response.json({ code: "KNOWLEDGE_DUPLICATE_PATH", message: "Duplicate target path" }, { status: 422 });
    }
    if (url === `${draftUrl}/tree`) return Response.json({ version: 1, manifestHash: "one", tree });
    if (url === `${draftUrl}/content?path=first.md`) return Response.json({ content: "# 第一份" });
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="管理 第一份"]')?.click());
  await click("重命名");
  const dialog = () => document.querySelector('[role="dialog"]')!;
  await enter(dialog().querySelector("input")!, "second.md");
  await click("保存", dialog());

  expect(dialog()).not.toBeNull();
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("同名");
  expect(container.querySelector(".kl-banner.error")).toBeNull();
});

it("warns clearly on rerun and sends expectedVersion when reorganizing from saved staging content", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  let rerunBody: unknown;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json([{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }]);
    if (url === `${draftUrl}/tree`) return Response.json({ version: 1, manifestHash: "one", tree });
    if (url === `${draftUrl}/content?path=first.md`) return Response.json({ content: "# 已保存正文" });
    if (url === `${draftUrl}/rerun` && init?.method === "POST") {
      rerunBody = init.body ? JSON.parse(String(init.body)) : undefined;
      return Response.json({ version: 2, manifestHash: "two", tree: [{ path: "01/first.md", title: "第一份" }] });
    }
    if (url === `${draftUrl}/content?path=01%2Ffirst.md`) return Response.json({ content: "# 已保存正文" });
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')!;
  await enter(editor, "# 尚未保存的新内容");
  await click("草稿选项", container);
  expect(container.textContent).toContain("基于当前已保存正文重新规划目录");
  await click("AI 重新整理目录", container);

  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("未保存");
  expect(dialog.textContent).toContain("已保存的正文");
  await click("放弃未保存修改并整理", dialog);

  expect(rerunBody).toEqual({ expectedVersion: 1 });
  expect(container.textContent).toContain("01/first.md");
});

it("displays actionable scanned-PDF error on 422 without creating an empty draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/student-sync") return Response.json({ configured: false });
    if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
    if (url === `${courseUrl}/releases`) return Response.json([]);
    if (url === `${courseUrl}/active`) return Response.json(null);
    if (url === `${courseUrl}/drafts`) return Response.json([]);
    if (url === `${courseUrl}/convert-documents` && init?.method === "POST") {
      return Response.json({
        code: "KNOWLEDGE_SCANNED_PDF_UNSUPPORTED",
        message: "无法导入纯扫描版 PDF（scanned.pdf）：未检测到可提取文本层，请先转为带文本层的 PDF 或 Markdown",
      }, { status: 422 });
    }
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(KnowledgeLibraryPage)));

  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(fileInput).not.toBeNull();
  const scannedFile = new File(["%PDF-1.4"], "scanned.pdf", { type: "application/pdf" });
  await act(async () => {
    Object.defineProperty(fileInput, "files", { value: [scannedFile], configurable: true });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  });

  const banner = container.querySelector(".kl-banner.error");
  expect(banner?.textContent).toContain("纯扫描版 PDF");
  expect(banner?.textContent).toContain("带文字层");
  expect(banner?.textContent).not.toContain("选择可用的历史版本");
  expect(fetchMock.mock.calls.some(([url]) => url === `${courseUrl}/imports`)).toBe(false);
});

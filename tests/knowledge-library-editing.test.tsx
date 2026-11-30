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
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one");
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    switch (url) {
      case "/api/courses": return Response.json([{ id: "course-one", name: "合成课程" }]);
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
  const button = [...scope.querySelectorAll("button")].find((item) => item.textContent?.trim().startsWith(text));
  expect(button).toBeDefined();
  await act(async () => button?.click());
}

async function enter(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  expect(element).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps unsaved text when a different file is deleted", async () => {
  await mount();
  await click("修订草稿", container);
  const editor = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')!;
  await enter(editor(), "# 未保存的草稿");
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="管理 第二份"]')?.click());
  await click("删除文件");
  await click("删除文件", document.querySelector('[role="dialog"]')!);
  expect(container.textContent).not.toContain("第二份");
  expect(editor().value).toBe("# 未保存的草稿");
});

it("keeps the new document form and its contents on import failure", async () => {
  const fetchMock = await mount();
  await click("新建文档", container);
  const dialog = () => document.querySelector('[aria-labelledby="new-doc-modal-title"]');
  await enter(dialog()!.querySelector("input")!, "新讲义.md");
  await enter(dialog()!.querySelector("textarea")!, "# 还未保存的新讲义");
  await click("导入为草稿", dialog()!);
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${courseUrl}/imports` && init?.method === "POST")).toBe(true);
  expect(dialog()?.querySelector("input")?.value).toBe("新讲义.md");
  expect(dialog()?.querySelector("textarea")?.value).toBe("# 还未保存的新讲义");
});

it("selects ?path= document, appends to current draft, and deletes draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/knowledge?course=course-one&path=second.md");
  let drafts = [{ id: "draft-one", draftVersion: 1, manifestHash: "one", status: "ready" }];
  let currentTree = [...tree];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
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
  await click("修订草稿", container);
  expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')?.value).toBe("# 第二份内容");

  await click("新建文档", container);
  const dialog = document.querySelector('[aria-labelledby="new-doc-modal-title"]')!;
  await enter(dialog.querySelector("input")!, "third.md");
  await enter(dialog.querySelector("textarea")!, "# 第三份");
  await click("追加到当前草稿", dialog);
  expect(fetchMock.mock.calls.some(([url, init]) => url === `${draftUrl}/files` && init?.method === "POST")).toBe(true);
  expect(container.textContent).toContain("第三份");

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
  await click("修订草稿", container);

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

  // Type into the live editor while PDF conversion is still waiting
  const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown 源文"]')!;
  await enter(editor, "# 转换等待期间继续编辑的内容");

  await act(async () => {
    resolveConversion(Response.json({ files: [{ relativePath: "extra.md", content: "# 追加文档" }] }));
    await uploadPromise;
  });

  expect(patchedContent).toBe("# 转换等待期间继续编辑的内容");
});

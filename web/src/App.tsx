import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { AdminShell } from "./components/AdminShell";
import { ToastProvider } from "./components/ToastProvider";
import { DashboardPage } from "./pages/DashboardPage";
import { ModelSettingsPage } from "./pages/ModelSettingsPage";
import { resolveAppRoute } from "./pages/model-settings-page-model";
import { navigateWithinApp } from "./lib/app-navigation";

const CourseQaPage = lazy(() => import("./pages/CourseQaPage.js").then(module => ({ default: module.CourseQaPage })));
const KnowledgeLibraryPage = lazy(() => import("./pages/KnowledgeLibraryPage.js").then(module => ({ default: module.KnowledgeLibraryPage })));
const RubricPage = lazy(() => import("./pages/RubricPage.js").then(module => ({ default: module.RubricPage })));
const GradingPage = lazy(() => import("./pages/GradingPage.js").then(module => ({ default: module.GradingPage })));
const GradingBatchPage = lazy(() => import("./pages/GradingBatchPage.js").then(module => ({ default: module.GradingBatchPage })));
const GradingBatchReviewPage = lazy(() => import("./pages/GradingBatchReviewPage.js").then(module => ({ default: module.GradingBatchReviewPage })));
const GradingExportPage = lazy(() => import("./pages/GradingExportPage.js").then(module => ({ default: module.GradingExportPage })));

export function App() {
  const [location, setLocation] = useState(() => ({ path: window.location.pathname, search: window.location.search }));
  useEffect(() => {
    const updateLocation = () => setLocation({ path: window.location.pathname, search: window.location.search });
    const navigate = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest("a");
      if (!(anchor instanceof HTMLAnchorElement) || anchor.download || (anchor.target && anchor.target !== "_self")) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      const url = new URL(anchor.href);
      if (url.origin !== window.location.origin || url.pathname.startsWith("/api/")) return;
      event.preventDefault();
      navigateWithinApp(url.href);
    };
    document.addEventListener("click", navigate);
    window.addEventListener("popstate", updateLocation);
    return () => {
      document.removeEventListener("click", navigate);
      window.removeEventListener("popstate", updateLocation);
    };
  }, []);
  const path = location.path;
  useEffect(() => {
    const titles: Record<string, string> = {
      "/setup": "首次设置 · Course Agent",
      "/settings/models": "模型设置 · Course Agent",
      "/qa": "课程答疑 · Course Agent",
      "/knowledge": "课程资料库 · Course Agent",
      "/rubrics": "评分量表 · Course Agent",
      "/grading": "单份批改 · Course Agent",
      "/grading/batches": "批量批改 · Course Agent",
      "/grading/batches/review": "批次复核 · Course Agent",
      "/grading/exports": "成绩导出 · Course Agent",
    };
    document.title = titles[path] ?? "课程总览 · Course Agent";
    try {
      window.scrollTo?.(0, 0);
    } catch {
      // Ignore unimplemented scrollTo in minimal DOM test runners.
    }
  }, [path]);
  if (path === "/setup") return <ToastProvider><ModelSettingsPage mode="setup" /></ToastProvider>;
  return <ToastProvider><SetupGuard path={path}><Suspense fallback={<p role="status">正在加载页面…</p>}><ApplicationPage path={path} /></Suspense></SetupGuard></ToastProvider>;
}

function SetupGuard({ path, children }: { path: string; children: ReactNode }) {
  const [configured, setConfigured] = useState<boolean>();
  useEffect(() => { void fetch("/api/system/models", { cache: "no-store" }).then((response) => response.json()).then((status: { primary?: { configured?: boolean } }) => setConfigured(status.primary?.configured === true)).catch(() => setConfigured(false)); }, []);
  if (configured === undefined) return <main className="app-boot-state"><p>正在检查模型设置…</p></main>;
  const route = resolveAppRoute(path, configured);
  if (route.kind === "redirect") { window.location.replace(route.href); return <main className="app-boot-state"><p>正在前往首次设置…</p></main>; }
  return children;
}

function ApplicationPage({ path }: { path: string }) {
  if (path === "/settings/models") return <AdminShell active="model-settings"><ModelSettingsPage mode="settings" /></AdminShell>;
  if (path === "/qa") return <AdminShell active="qa" compactDefault><CourseQaPage /></AdminShell>;
  if (path === "/knowledge") return <AdminShell active="knowledge"><KnowledgeLibraryPage /></AdminShell>;
  if (path === "/rubrics") return <AdminShell active="rubrics" compactDefault><RubricPage /></AdminShell>;
  if (path === "/grading") return <AdminShell active="grading" compactDefault><GradingPage /></AdminShell>;
  if (path === "/grading/batches/review") return <AdminShell active="batch-grading" compactDefault><GradingBatchReviewPage /></AdminShell>;
  if (path === "/grading/batches") return <AdminShell active="batch-grading"><GradingBatchPage /></AdminShell>;
  if (path === "/grading/exports") return <AdminShell active="grading-exports" compactDefault><GradingExportPage /></AdminShell>;
  return <AdminShell active="dashboard"><DashboardPage /></AdminShell>;
}

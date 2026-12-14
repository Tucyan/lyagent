import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "katex/dist/katex.min.css";
import "./styles/tokens.css";
import "./styles.css";
import "./styles/ux-polish.css";
import "./styles/grading-conversation.css";
import "./styles/dashboard.css";
import "./styles/knowledge.css";
import "./styles/converter-notice.css";
import "./styles/tool-activity.css";
import "./styles/sidebar-labels.css";
import "./styles/rubric.css";
import "./styles/rubric-preview.css";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

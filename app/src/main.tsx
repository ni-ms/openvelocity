import React, { type ComponentType } from "react";
import ReactDOM from "react-dom/client";
import { post } from "./api";
import "./theme.css";

// Three windows share this page. Each loads only its own code.
const mode = location.hash.replace("#", "");
const load: Promise<{ default: ComponentType }> = mode === "overlay" ? import("./Overlay") : mode === "pip" ? import("./Pip") : import("./Pill");

// Send any error in this window to the engine's log file.
const report = (event: string, data: Record<string, unknown>) => post("/api/log", { event, level: "error", window: mode || "pill", data }).catch(() => {});
window.addEventListener("error", (e) => report("error", { message: e.message, source: e.filename, line: e.lineno, stack: e.error?.stack }));
window.addEventListener("unhandledrejection", (e) => report("unhandled_rejection", { message: String(e.reason?.message ?? e.reason), stack: e.reason?.stack }));

/** A crash in one view must not leave an empty window behind. The overlay stays invisible instead. */
class Recover extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: Error) { report("crash", { message: e.message, stack: e.stack }); }
  render() {
    if (!this.state.failed) return this.props.children;
    if (mode === "overlay" || mode === "pip") return null;
    return <div className="crash" role="alert"><span>The panel ran into a problem.</span><button className="gbtn" onClick={() => location.reload()}>Reload</button></div>;
  }
}

load.then(({ default: Root }) => ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode><Recover><Root /></Recover></React.StrictMode>));

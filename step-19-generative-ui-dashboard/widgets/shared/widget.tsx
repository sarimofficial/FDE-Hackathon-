// What every widget shares: the connection to the host, the tool's input and
// result, the host's theme, and the loading, error and empty states.
//
// Only standard MCP Apps APIs (@modelcontextprotocol/ext-apps), nothing Claude-only
// or ChatGPT-only, so the same file renders in both (book lesson 20.9).
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./widget.css";

// The part of a tool result a widget reads. structuredContent is the tool's typed
// answer (its outputSchema); content is the text every client gets.
export interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

export interface WidgetState<T> {
  app: App | null;
  // The arguments the model passed to the tool (for example list_orders' filters).
  input: Record<string, unknown> | null;
  // The tool's structured answer, or null while waiting or after an error.
  data: T | null;
  // The tool's text, shown when there is no structured answer (an error, for instance).
  message: string | null;
  connectionError: Error | null;
}

export function textOf(result: ToolResult | null | undefined): string {
  return (result?.content ?? []).map((part) => part.text ?? "").join("\n").trim();
}

// Connects to the host once. The handlers are set before connect(), so the first
// tool input and result are never missed. autoResize makes the iframe's height
// follow the content. useHostStyles applies the host's theme and CSS variables
// (light or dark, fonts, colours), so the widget looks native in each client.
export function useWidget<T>(name: string): WidgetState<T> {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<ToolResult | null>(null);
  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? {});
      created.ontoolresult = (params) => setResult(params as ToolResult);
    },
  });
  useHostStyles(app, app?.getHostContext());
  const ok = result !== null && !result.isError && result.structuredContent !== undefined;
  return {
    app,
    input,
    data: ok ? (result.structuredContent as T) : null,
    message: result === null ? null : textOf(result) || "The tool returned nothing to show.",
    connectionError: error,
  };
}

// The frame around every widget: a title, then the loading, error or content state.
export function Frame(props: { title: string; state: WidgetState<unknown>; children?: ReactNode }) {
  const { state } = props;
  let body: ReactNode = props.children;
  if (state.connectionError) {
    body = <p className="note error" role="alert">Could not connect to the chat app: {state.connectionError.message}</p>;
  } else if (state.data === null && state.message !== null) {
    body = <p className="note error" role="alert">{state.message}</p>;
  } else if (state.data === null) {
    body = <p className="note" aria-live="polite">Loading…</p>;
  }
  return (
    <main className="widget">
      <h1>{props.title}</h1>
      {body}
    </main>
  );
}

// Mounts a widget's root component into <div id="root">.
export function mount(node: ReactNode) {
  const element = document.getElementById("root");
  if (!element) throw new Error("The widget's HTML has no #root element.");
  createRoot(element).render(node);
}

// Pakistani rupees, whole numbers, with thousands separators: PKR 12,500.
export function pkr(amount: number): string {
  return money(amount, "PKR");
}

// Step 19: an amount in the company's own currency (the dashboard is told which), whole, with separators.
export function money(amount: number, currency = "PKR"): string {
  return `${currency} ${Math.round(amount).toLocaleString("en-US")}`;
}

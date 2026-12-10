// Builds ONE widget into ONE self-contained HTML file: React, CSS and JavaScript
// all inlined (vite-plugin-singlefile). It has to be one file because the host
// renders it in a sandboxed iframe that, by default, may load nothing from any
// other address (book lesson 20.6). scripts/build-widgets.mjs runs this once per
// widget, choosing which with WIDGET=<name>, and checks each file's size.
//
//   widgets/orders-table.html  ->  dist/widgets/orders-table.html
//
// src/widgets.ts imports the built files as text, so they ship inside the Worker.
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to the widget to build, for example WIDGET=orders-table (scripts/build-widgets.mjs does this).");

const root = fileURLToPath(new URL("./widgets", import.meta.url).href);

export default defineConfig({
  root,
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: fileURLToPath(new URL("./dist/widgets", import.meta.url).href),
    // The other widgets' files are already there; keep them.
    emptyOutDir: false,
    rollupOptions: { input: `${root}/${widget}.html` },
  },
});

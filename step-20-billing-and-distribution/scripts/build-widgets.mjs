// npm run build:widgets: builds every widget into dist/widgets/<name>.html, one
// self-contained HTML file each, then checks two things before the server may
// serve them:
//   1. Size. Each file is sent to the host on resources/read (hosts cache it), so it
//      stays under BUDGET_KB. Measured on 9 Dec: a skeleton widget is 447 KB minified,
//      126 KB gzipped, mostly Zod (which @modelcontextprotocol/ext-apps needs for its
//      messages) and React. Trimming that would mean leaving the standard SDK, so the
//      budget leaves room for the screens on top, not for another library.
//   2. Self-contained. No <script src> or <link href> pointing at another address:
//      the iframe's sandbox would block it and the widget would render blank.
//   3. Step 16 (SECURITY.md, risk 1): no HTML sink in the widgets' OWN sources. Widgets show customer and product
//      names written by outsiders; React renders them as text, but only while no widget turns a string into markup.
//      So the build fails if a source under widgets/ uses one of HTML_SINKS. (Checked in the sources, not the bundle:
//      React itself contains these names.)
// `npm run deploy`, `npm run dev` and `npm test` run this first.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

export const WIDGETS = ["orders-table", "sales-chart", "order-form", "report-task", "dashboard", "my-plan"];
const BUDGET_KB = 512;
export const HTML_SINKS = /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write(?:ln)?|createContextualFragment|srcdoc)\b|\beval\s*\(|new\s+Function\s*\(/;

const vite = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
const config = fileURLToPath(new URL("../vite.widgets.config.ts", import.meta.url));

let failed = false;

const widgetSources = fileURLToPath(new URL("../widgets/", import.meta.url));
for (const entry of readdirSync(widgetSources, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.(?:tsx?|jsx?|html)$/.test(entry.name)) continue;
  const path = `${entry.parentPath ?? entry.path}/${entry.name}`;
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, index) => {
      const sink = line.match(HTML_SINKS);
      if (sink) {
        console.error(`FAIL  ${path}:${index + 1} uses ${sink[0]}: render outside text with React (as text), never as HTML.`);
        failed = true;
      }
    });
}
if (failed) process.exit(1);

for (const widget of WIDGETS) {
  const run = spawnSync(process.execPath, [vite, "build", "--config", config, "--logLevel", "warn"], {
    env: { ...process.env, WIDGET: widget },
    stdio: "inherit",
  });
  if (run.status !== 0) {
    console.error(`build-widgets: ${widget} failed to build.`);
    process.exit(1);
  }
  const file = fileURLToPath(new URL(`../dist/widgets/${widget}.html`, import.meta.url));
  const html = readFileSync(file, "utf8");
  const kb = Buffer.byteLength(html) / 1024;
  const gzipKb = gzipSync(html).length / 1024;
  const external = html.match(/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
  const problems = [];
  if (kb > BUDGET_KB) problems.push(`${kb.toFixed(1)} KB is over the ${BUDGET_KB} KB budget`);
  if (external) problems.push(`it loads something from another address: ${external[0]}`);
  console.log(`${problems.length ? "FAIL" : "ok  "}  ${widget.padEnd(13)} ${kb.toFixed(1).padStart(6)} KB (${gzipKb.toFixed(0)} KB gzipped)${problems.length ? `  (${problems.join("; ")})` : ""}`);
  if (problems.length) failed = true;
}
if (failed) process.exit(1);

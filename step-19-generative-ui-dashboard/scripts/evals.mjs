// Step 17: `npm run evals`, the automated eval of how a model picks this server's tools.
//
// Part 1 (choice only, 30 prompts): reads the tool definitions from the deployed server's tools/list, sends each
// prompt in evals/prompts.json to the model with those definitions, and checks which tool and arguments it picks and
// which widget the user would see. Nothing runs: the model returns the tool call and the script stops there, so
// write tools are safe to include.
//
// Part 2 (live, the `live: true` prompts): the tools really run on the deployed server, with the user's own sign-in.
// Only the server's read-only tools are offered, and the token itself has only sales:read, so this part cannot
// change any data.
//
// Two providers:
// - claude (default, `npm run evals`): the Claude API. Part 2 attaches the server through the Claude API's MCP
//   connector (Anthropic's servers call /mcp), with an allowlist of the read-only tools. Needs ANTHROPIC_API_KEY in
//   .dev.vars and API credits; a full run costs about a dollar.
// - workers-ai (`npm run evals:free`): an open model on Cloudflare Workers AI, for accounts without Claude API
//   credits. It fits in Workers AI's free daily allocation. It has no MCP connector, so in part 2 this script runs
//   the tool call itself through the server's tools/call and hands the result back for the answer. Needs
//   WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env.ai. It measures how clear the tool definitions are to
//   another model, not what Claude would do, so say which provider a result came from.
//
// Both need a sign-in from `npm run evals:token`. Results: evals/results/<date>-<provider>.json (every answer) and
// evals/RESULTS.md (the tables of the latest run).
//
// Step 18: `npm run evals:staging` runs the same suite against STAGING before a release (scripts/staging-evals.mjs
// signs a staging test user in and passes the token as EVAL_MCP_ACCESS_TOKEN), with --gate: the run fails when a
// part's pass rate drops below the accepted baseline in evals/baseline.json, and CI then blocks the production deploy.
//
// Usage: npm run evals [-- --part 1|2] [-- --only e01,e04] [-- --gate] [-- --suite dashboard]
//        npm run evals:free [-- --model @cf/...]
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STEP_DIR, devVar, mcpUrlFromWrangler, setDevVar } from "./eval-lib.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const PROVIDER = option("--provider", "claude");
const part = option("--part", "all");
const only = args.includes("--only") ? new Set(option("--only").split(",")) : null;
const CONCURRENCY = 4;
let rpcId = 0; // JSON-RPC request IDs for calls to the server

const PROVIDERS = {
  claude: {
    model: "claude-opus-5-5",
    // Claude Opus 5.5 list prices, US dollars per million tokens (cache writes are 1.25x input). Estimate only.
    price: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
  },
  "workers-ai": {
    // Picked from the Workers AI models with function calling: cheap enough that a full run stays inside the free
    // 10,000 neurons a day. Prices from the model catalog, US dollars per million tokens.
    model: option("--model", "@cf/google/gemma-4-26b-a4b-it"),
    price: { input: 0.1, cacheWrite: 0.1, cacheRead: 0.1, output: 0.3 },
  },
};
if (!PROVIDERS[PROVIDER]) fail(`Unknown --provider ${PROVIDER}. Use claude or workers-ai.`);
const { model: MODEL, price: PRICE } = PROVIDERS[PROVIDER];
const EFFORT = "medium"; // Claude only

// Step 19: --suite dashboard runs evals/dashboard-prompts.json (which panels show_dashboard is asked for) and writes
// evals/DASHBOARD-RESULTS.md, leaving the step 17 suite and its results as they are.
const SUITE = option("--suite", "tools");
if (!["tools", "dashboard"].includes(SUITE)) fail(`Unknown --suite ${SUITE}. Use tools or dashboard.`);
const suite = JSON.parse(readFileSync(join(STEP_DIR, "evals", SUITE === "dashboard" ? "dashboard-prompts.json" : "prompts.json"), "utf8"));
const prompts = suite.prompts.filter((p) => !only || only.has(p.id));
const SYSTEM =
  "You are a helpful assistant connected to Stockroom, the sales assistant of a wholesale distributor in Pakistan, " +
  `through its MCP server. Use its tools when they help with the user's request. Today is ${suite.today}.`;

const anthropic = PROVIDER === "claude" ? claudeClient() : null;
const workersAi = PROVIDER === "workers-ai" ? workersAiSettings() : null;
const mcpUrl = mcpUrlFromWrangler();
// A token handed in (staging-evals.mjs) is used as it is; otherwise the saved sign-in is refreshed.
const accessToken = process.env.EVAL_MCP_ACCESS_TOKEN || (await refreshAccessToken());
const serverTools = await listServerTools(accessToken);
const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
const startedAt = new Date();

console.log(`Server: ${mcpUrl} (${serverTools.length} tools). Provider: ${PROVIDER}, model ${MODEL}.`);
const part1 = part === "all" || part === "1" ? await runPart1() : [];
const part2 = part === "all" || part === "2" ? await runPart2() : [];
writeResults(part1, part2);
if (args.includes("--gate")) gate(part1, part2);

// ---------------------------------------------------------------- part 1: which tool would the model pick?

async function runPart1() {
  const tools = modelTools(serverTools);
  // The first request writes the prompt cache (tools + system), the rest read it.
  const results = [await choose(prompts[0], tools)];
  results.push(...(await pool(prompts.slice(1), (p) => choose(p, tools))));
  console.log(`Part 1: ${results.filter((r) => r.pass).length}/${results.length} passed.`);
  return results;
}

async function choose(p, tools) {
  try {
    const got = PROVIDER === "claude" ? await askClaude(p.prompt, tools) : await askWorkersAi([{ role: "user", content: p.prompt }], tools);
    return grade1(p, got);
  } catch (error) {
    stopOnAuthError(error);
    return grade1(p, { error: errorText(error) });
  }
}

async function askClaude(prompt, tools) {
  const response = await anthropic.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: EFFORT },
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    tools,
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: prompt }],
  });
  addUsage(response.usage.input_tokens, response.usage.output_tokens, response.usage.cache_creation_input_tokens, response.usage.cache_read_input_tokens);
  if (response.stop_reason === "refusal") return { refused: true, servedBy: response.model };
  return {
    calls: response.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input })),
    text: response.content.filter((b) => b.type === "text").map((b) => b.text).join(" ").trim(),
    servedBy: response.model,
  };
}

/** One Chat Completions call to Workers AI's OpenAI-compatible endpoint. Returns the parsed calls and the raw message. */
async function askWorkersAi(messages, tools) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${workersAi.account}/ai/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${workersAi.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "system", content: SYSTEM }, ...messages],
      tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
      tool_choice: "auto",
      max_tokens: 4000,
    }),
  });
  if (!res.ok) throw new Error(`Workers AI HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  addUsage(json.usage?.prompt_tokens, json.usage?.completion_tokens);
  const message = json.choices?.[0]?.message ?? {};
  const calls = (message.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function?.name, input: parseArguments(c.function?.arguments) }));
  return { calls, text: (message.content ?? "").trim(), servedBy: json.model ?? MODEL, message };
}

function grade1(p, got) {
  const expected = p.tool === null ? [] : [p.tool].flat();
  const first = got.calls?.[0];
  const toolOk = !got.error && !got.refused && (expected.length === 0 ? !first : !!first && expected.includes(first.name));
  const argProblems = toolOk && first ? checkArgs(p.args, first.input) : [];
  const widget = first ? widgetOf(first.name) : null;
  const widgetOk = p.widget === "any" || (toolOk && widget === p.widget);
  const result = {
    id: p.id,
    prompt: p.prompt,
    expected: p.tool,
    chosen: got.calls?.map((c) => c.name) ?? [],
    input: first?.input ?? null,
    toolOk,
    argsOk: toolOk && argProblems.length === 0,
    argProblems,
    widget,
    widgetOk,
    pass: toolOk && argProblems.length === 0 && widgetOk,
    servedBy: got.servedBy ?? null,
    note: got.error ?? (got.refused ? "refused" : !first && got.text ? `answered in text: ${got.text.slice(0, 160)}` : undefined),
  };
  console.log(`  ${result.pass ? "PASS" : "FAIL"} ${p.id} expected ${[p.tool].flat().join("|") || "no tool"}, got ${result.chosen.join(", ") || "no tool"}${argProblems.length ? ` (${argProblems.join("; ")})` : ""}`);
  return result;
}

function checkArgs(expected, actual) {
  const problems = [];
  for (const [key, want] of Object.entries(expected ?? {})) {
    const have = actual?.[key];
    const show = JSON.stringify(have);
    if (want === "*") {
      if (have === undefined || have === "") problems.push(`${key} missing`);
    } else if (typeof want === "string" && want.startsWith("re:")) {
      if (have === undefined || !new RegExp(want.slice(3), "i").test(String(have))) problems.push(`${key}=${show}, wanted ${want.slice(3)}`);
    } else if (typeof want === "string" && want.startsWith("kinds:")) {
      // Step 19: show_dashboard's panels must include each listed kind. "trend+forecast" is a trend panel with
      // forecast_months of 1 or more; "ranking:customer" is a ranking by customer. Extra panels are allowed.
      const panels = Array.isArray(have) ? have : [];
      for (const need of want.slice(6).split(",")) {
        const [kind, extra] = need.split(/[+:]/);
        const found = panels.some((panel) =>
          panel?.kind === kind &&
          (need.includes("+forecast") ? Number(panel.forecast_months ?? 0) >= 1 : true) &&
          (need.includes(":") ? (panel.by ?? "product") === extra : true));
        if (!found) problems.push(`no ${need} panel in ${JSON.stringify(panels.map((p) => p?.kind))}`);
      }
    } else if (typeof want === "string" && want.startsWith("len:")) {
      if (!Array.isArray(have) || have.length !== Number(want.slice(4))) problems.push(`${key} has ${Array.isArray(have) ? have.length : 0} items, wanted ${want.slice(4)}`);
    } else if (typeof want === "string") {
      if (typeof have !== "string" || have.toLowerCase() !== want.toLowerCase()) problems.push(`${key}=${show}, wanted ${want}`);
    } else if (have !== want) problems.push(`${key}=${show}, wanted ${JSON.stringify(want)}`);
  }
  return problems;
}

function widgetOf(toolName) {
  const tool = serverTools.find((t) => t.name === toolName);
  const uri = tool?._meta?.ui?.resourceUri ?? tool?._meta?.["ui/resourceUri"];
  return uri ? uri.replace(/^ui:\/\/[^/]+\//, "").replace(/\.html$/, "") : null;
}

// ---------------------------------------------------------------- part 2: live, with the tools really running

async function runPart2() {
  const readOnly = serverTools.filter((t) => t.annotations?.readOnlyHint === true);
  const live = prompts.filter((p) => p.live);
  const results = await pool(live, (p) => (PROVIDER === "claude" ? liveClaude(p, readOnly.map((t) => t.name)) : liveWorkersAi(p, modelTools(readOnly))));
  console.log(`Part 2: ${results.filter((r) => r.pass).length}/${results.length} passed (read-only tools offered: ${readOnly.length}).`);
  return results;
}

/** Claude with the server attached through the MCP connector: Anthropic's servers make the tool calls. */
async function liveClaude(p, readOnlyNames) {
  const messages = [{ role: "user", content: p.prompt }];
  const ran = [];
  const errors = [];
  let text = "";
  let servedBy = null;
  try {
    // pause_turn means the API stopped a long turn early; sending the turn back lets it carry on.
    for (let round = 0; round < 4; round++) {
      const response = await anthropic.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: EFFORT },
        system: SYSTEM,
        mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: accessToken }],
        tools: [
          {
            type: "mcp_toolset",
            mcp_server_name: "stockroom",
            // Allowlist: every tool off, then only the read-only ones on.
            default_config: { enabled: false },
            configs: Object.fromEntries(readOnlyNames.map((name) => [name, { enabled: true }])),
          },
        ],
        messages,
      });
      addUsage(response.usage.input_tokens, response.usage.output_tokens, response.usage.cache_creation_input_tokens, response.usage.cache_read_input_tokens);
      servedBy = response.model;
      const byId = new Map();
      for (const block of response.content) {
        if (block.type === "mcp_tool_use") {
          ran.push(block.name);
          byId.set(block.id, block.name);
        }
        if (block.type === "mcp_tool_result" && block.is_error) {
          const body = typeof block.content === "string" ? block.content : block.content.map((c) => c.text).join(" ");
          errors.push(`${byId.get(block.tool_use_id) ?? "tool"}: ${body.slice(0, 160)}`);
        }
        if (block.type === "text") text += block.text;
      }
      if (response.stop_reason === "refusal") errors.push("refused");
      if (response.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: response.content });
    }
  } catch (error) {
    stopOnAuthError(error);
    errors.push(errorText(error));
  }
  return grade2(p, { ran, errors, text, servedBy });
}

/** Workers AI has no MCP connector: the script makes the tool call through the server's tools/call itself. */
async function liveWorkersAi(p, tools) {
  const ran = [];
  const errors = [];
  let text = "";
  let servedBy = null;
  try {
    const messages = [{ role: "user", content: p.prompt }];
    const first = await askWorkersAi(messages, tools);
    servedBy = first.servedBy;
    text = first.text;
    if (first.calls.length) {
      const toolMessages = [];
      for (const call of first.calls) {
        ran.push(call.name);
        let content;
        try {
          const result = await rpc(accessToken, "tools/call", { name: call.name, arguments: call.input ?? {} });
          content = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
          if (result.isError) errors.push(`${call.name}: ${content.slice(0, 160)}`);
        } catch (error) {
          content = `Error: ${errorText(error)}`;
          errors.push(`${call.name}: ${errorText(error)}`);
        }
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: content.slice(0, 12000) });
      }
      const second = await askWorkersAi([...messages, { role: "assistant", content: first.message.content ?? null, tool_calls: first.message.tool_calls }, ...toolMessages], tools);
      text = second.text;
    }
  } catch (error) {
    errors.push(errorText(error));
  }
  return grade2(p, { ran, errors, text, servedBy });
}

function grade2(p, { ran, errors, text, servedBy }) {
  const expected = [p.tool].flat();
  const toolOk = ran.some((name) => expected.includes(name));
  const result = {
    id: p.id,
    prompt: p.prompt,
    expected: p.tool,
    ran,
    toolOk,
    errors,
    answered: text.trim().length > 0,
    answerStart: text.trim().slice(0, 200),
    pass: toolOk && errors.length === 0 && text.trim().length > 0,
    servedBy,
  };
  console.log(`  ${result.pass ? "PASS" : "FAIL"} ${p.id} ran ${ran.join(", ") || "nothing"}${errors.length ? `; errors: ${errors.join("; ")}` : ""}`);
  return result;
}

// ---------------------------------------------------------------- the server: sign-in, tools/list, tools/call

/** MCP tool definitions in the shape both providers take. Hosts hide app-only helper tools from the model, so do we. */
function modelTools(tools) {
  return tools
    .filter((t) => !(t._meta?.ui?.visibility?.length === 1 && t._meta.ui.visibility[0] === "app"))
    .map((t) => {
      const { $schema, ...input_schema } = t.inputSchema ?? { type: "object", properties: {} };
      return { name: t.name, description: t.description ?? "", input_schema };
    });
}

async function refreshAccessToken() {
  const clientId = devVar("EVAL_MCP_CLIENT_ID");
  const refreshToken = devVar("EVAL_MCP_REFRESH_TOKEN");
  if (!clientId || !refreshToken) fail("No eval sign-in in .dev.vars. Run: npm run evals:token");
  const resourceMeta = await (await fetch(new URL("/.well-known/oauth-protected-resource/mcp", mcpUrl))).json();
  const issuer = new URL(resourceMeta.authorization_servers[0]);
  const asMeta = await (await fetch(new URL(`/.well-known/oauth-authorization-server${issuer.pathname}`, issuer))).json();
  const res = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: mcpUrl }),
  });
  if (!res.ok) fail(`The eval sign-in has expired or was revoked (HTTP ${res.status}). Run: npm run evals:token`);
  const tokens = await res.json();
  // Refresh tokens rotate: keep the new one for the next run.
  if (tokens.refresh_token && tokens.refresh_token !== refreshToken) setDevVar("EVAL_MCP_REFRESH_TOKEN", tokens.refresh_token);
  return tokens.access_token;
}

async function listServerTools(token) {
  const tools = [];
  let cursor;
  try {
    do {
      const result = await rpc(token, "tools/list", cursor ? { cursor } : {});
      tools.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);
  } catch (error) {
    fail(errorText(error));
  }
  return tools;
}

async function rpc(token, method, params) {
  const id = ++rpcId;
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!res.ok) throw new Error(`${method} on the server failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = await res.text();
  // Streamable HTTP may answer as JSON or as an SSE stream; the response is the event with our id.
  const messages = res.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(body)];
  const json = (messages.find((m) => m.id === id) ?? messages.find((m) => "result" in m || "error" in m)) ?? {};
  if (json.error) throw new Error(`${method} on the server failed: ${json.error.message}`);
  return json.result;
}

// ---------------------------------------------------------------- results

function writeResults(part1, part2) {
  const cost = (usage.input * PRICE.input + usage.cacheWrite * PRICE.cacheWrite + usage.cacheRead * PRICE.cacheRead + usage.output * PRICE.output) / 1e6;
  const day = startedAt.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
  const fallbacks = [...part1, ...part2].filter((r) => PROVIDER === "claude" && r.servedBy && r.servedBy !== MODEL).length;
  const run = { startedAt: startedAt.toISOString(), server: mcpUrl, provider: PROVIDER, model: MODEL, usage, estimatedCostUsd: Number(cost.toFixed(4)), part1, part2 };
  const dir = join(STEP_DIR, "evals", "results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${day}-${PROVIDER}${SUITE === "dashboard" ? "-dashboard" : ""}.json`), JSON.stringify(run, null, 2) + "\n");

  const cell = (s) => String(s ?? "").replace(/\r?\n/g, " ⏎ ").replace(/\|/g, "\\|");
  const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const mark = (ok) => (ok ? "✅" : "❌");
  const who =
    PROVIDER === "claude"
      ? `\`${MODEL}\` on the Claude API (effort ${EFFORT})`
      : `\`${MODEL}\` on Cloudflare Workers AI, standing in for Claude (see the note in NOTES.md)`;
  const tokens = PROVIDER === "claude"
    ? `${usage.input} input, ${usage.cacheWrite} cache write, ${usage.cacheRead} cache read, ${usage.output} output`
    : `${usage.input} input, ${usage.output} output`;
  const lines = [
    "# Eval results",
    "",
    `Run on ${day} by \`npm run ${PROVIDER === "claude" ? "evals" : "evals:free"}\` against \`${mcpUrl}\` with ${who}. ` +
      `Tokens: ${tokens}; about $${cost.toFixed(cost < 0.1 ? 3 : 2)}.` + (fallbacks ? ` ${fallbacks} answer(s) came from a fallback model.` : ""),
    "",
  ];
  if (part1.length) {
    lines.push(
      `## Part 1: tool choice (${part1.filter((r) => r.pass).length}/${part1.length} passed)`,
      "",
      "The model saw the server's real tool definitions and picked a tool for each prompt; nothing ran.",
      "",
      "| # | Prompt | Expected | Chosen | Tool | Args | Widget | Pass | Note |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...part1.map((r) =>
        `| ${r.id} | ${cell(short(r.prompt, 70))} | ${cell([r.expected].flat().join(" or ") || "no tool")} | ${cell(r.chosen.join(", ") || "no tool")} | ${mark(r.toolOk)} | ${mark(r.argsOk || (r.toolOk && !r.input))} | ${cell(r.widget ?? "none")} ${mark(r.widgetOk)} | ${mark(r.pass)} | ${cell(r.argProblems.join("; ") || r.note || "")} |`),
      "",
    );
  }
  if (part2.length) {
    const how = PROVIDER === "claude"
      ? "The deployed server attached with the Claude API's MCP connector, read-only tools only; the tools really ran."
      : "The model picked from the read-only tools only; the script ran its call on the deployed server (tools/call) and gave the result back for the answer.";
    lines.push(
      `## Part 2: live against the deployed server (${part2.filter((r) => r.pass).length}/${part2.length} passed)`,
      "",
      how,
      "",
      "| # | Prompt | Expected | Tools that ran | Errors | Answered | Pass |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...part2.map((r) => `| ${r.id} | ${cell(short(r.prompt, 70))} | ${cell(r.expected)} | ${cell(r.ran.join(", ") || "none")} | ${cell(r.errors.join("; ") || "none")} | ${mark(r.answered)} | ${mark(r.pass)} |`),
      "",
    );
  }
  const resultsFile = SUITE === "dashboard" ? "DASHBOARD-RESULTS.md" : "RESULTS.md";
  writeFileSync(join(STEP_DIR, "evals", resultsFile), lines.join("\n"));
  console.log(`Wrote evals/${resultsFile} and evals/results/${day}-${PROVIDER}${SUITE === "dashboard" ? "-dashboard" : ""}.json. Estimated cost: ${cost.toFixed(4)}.`);
}

// ---------------------------------------------------------------- helpers

function claudeClient() {
  const apiKey = devVar("ANTHROPIC_API_KEY");
  if (!apiKey && !process.env.ANTHROPIC_AUTH_TOKEN) fail("No Claude API key. Put ANTHROPIC_API_KEY=... in .dev.vars, or run `npm run evals:free`.");
  return new Anthropic(apiKey ? { apiKey } : {});
}

function workersAiSettings() {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) fail("Set WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env.ai (see .env.ai.example).");
  return { token, account };
}

function parseArguments(raw) {
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return { _unparsed: String(raw).slice(0, 200) };
  }
}

function addUsage(input = 0, output = 0, cacheWrite = 0, cacheRead = 0) {
  usage.input += input ?? 0;
  usage.output += output ?? 0;
  usage.cacheWrite += cacheWrite ?? 0;
  usage.cacheRead += cacheRead ?? 0;
}

async function pool(items, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await work(items[i]);
      }
    }),
  );
  return results;
}

function stopOnAuthError(error) {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    fail("The Claude API refused the key. Put a valid ANTHROPIC_API_KEY in .dev.vars.");
  }
  if (error instanceof Anthropic.BadRequestError && /credit balance/i.test(error.message)) {
    fail("The Claude API account has no credits. Add credits in the Console (Plans & Billing), or run `npm run evals:free`.");
  }
}

function errorText(error) {
  if (error instanceof Anthropic.APIError) return `API error ${error.status}: ${error.message}`.slice(0, 300);
  return String(error?.message ?? error).slice(0, 300);
}

// Step 18: the release gate. evals/baseline.json holds the pass counts last accepted for each provider and how many
// prompts may fail beyond them (models are not fully deterministic). Below that, the release is blocked.
function gate(part1, part2) {
  const baseline = JSON.parse(readFileSync(join(STEP_DIR, "evals", "baseline.json"), "utf8"))[PROVIDER];
  if (!baseline) fail(`No baseline for provider ${PROVIDER} in evals/baseline.json: the gate cannot decide.`);
  let blocked = false;
  for (const [name, results] of [["part1", part1], ["part2", part2]]) {
    if (!results.length) continue;
    const { passed: accepted, of, allowedDrop } = baseline[name];
    const passed = results.filter((r) => r.pass).length;
    // Compared as a rate, so a run with --only or a changed prompt count is still judged fairly.
    const floor = (accepted - allowedDrop) / of;
    const ok = passed / results.length >= floor;
    blocked ||= !ok;
    console.log(`Gate ${name}: ${passed}/${results.length} passed, the floor is ${(floor * 100).toFixed(0)}% (baseline ${accepted}/${of}, ${allowedDrop} may drop): ${ok ? "PASS" : "BLOCKED"}`);
  }
  if (blocked) fail("The eval pass rate dropped below the baseline: the release is blocked. See evals/RESULTS.md.");
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

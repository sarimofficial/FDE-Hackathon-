// The three small pages of the sign-in flow, served by the Worker itself:
//   /sign-in         sign in or create an account (email and password)
//   /select-company  pick which company this connection acts for
//   /consent         allow or deny the app (Claude, ChatGPT) access
// Better Auth redirects the browser to each page with a signed query string.
// The page sends that string back as `oauth_query`, so Better Auth can continue
// the same authorization. The pages hold no OAuth logic of their own.

const STYLE = `
  :root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --text: #16181d; --muted: #5b6270; --line: #d9dde3; --accent: #1f6feb; --error: #b42318; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111317; --card: #1a1d23; --text: #e8eaee; --muted: #9aa2b1; --line: #2d323b; --accent: #4c8df6; --error: #f97066; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
  main { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p { color: var(--muted); margin: 0 0 16px; }
  label { display: block; font-size: 14px; margin: 12px 0 4px; }
  input { width: 100%; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; font: inherit; }
  button { width: 100%; margin-top: 16px; padding: 10px; border: 0; border-radius: 8px; background: var(--accent); color: #fff; font: inherit; cursor: pointer; }
  button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
  button:disabled { opacity: .6; cursor: default; }
  .link { background: none; border: 0; color: var(--accent); padding: 0; margin-top: 16px; width: auto; }
  .error { color: var(--error); min-height: 1.5em; margin: 12px 0 0; }
  .hidden { display: none; }
  code { word-break: break-all; }
`;

// Shared helpers for every page: send JSON to the auth API with the signed query.
const HELPERS = `
  const oauthQuery = location.search.slice(1);
  const errorBox = document.getElementById("error");
  function showError(message) { errorBox.textContent = message; }
  async function post(path, body) {
    const response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Please try again.");
    return data;
  }
  // Better Auth answers { redirect: true, url } with the next step of the flow.
  function follow(data) { if (data && data.url) { location.href = data.url; return true; } return false; }
`;

const SIGN_IN_BODY = `
  <h1 id="title">Sign in</h1>
  <p>to connect your Stockroom sales data (learn-mcp-step-06).</p>
  <form id="form">
    <div id="name-row" class="hidden">
      <label for="name">Your name</label>
      <input id="name" name="name" autocomplete="name" maxlength="100">
    </div>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password (at least 10 characters)</label>
    <input id="password" name="password" type="password" autocomplete="current-password" minlength="10" required>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <p class="error" id="error" role="alert"></p>
  <button class="link" id="toggle" type="button">New here? Create an account</button>
`;

const SIGN_IN_SCRIPT = `
  let creating = false;
  const form = document.getElementById("form"), submit = document.getElementById("submit");
  document.getElementById("toggle").addEventListener("click", () => {
    creating = !creating;
    document.getElementById("name-row").classList.toggle("hidden", !creating);
    document.getElementById("name").required = creating;
    document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
    document.getElementById("title").textContent = creating ? "Create an account" : "Sign in";
    submit.textContent = creating ? "Create account" : "Sign in";
    document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
    showError("");
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true; showError("");
    const email = form.email.value.trim(), password = form.password.value;
    try {
      const data = creating
        ? await post("/sign-up/email", { name: form.name.value.trim(), email, password })
        : await post("/sign-in/email", { email, password });
      // Sign-in continues the flow itself. After sign-up, tell Better Auth the account was created.
      if (!follow(data)) follow(await post("/oauth2/continue", creating ? { created: true } : {}));
    } catch (error) { showError(error.message); submit.disabled = false; }
  });
`;

const SELECT_COMPANY_BODY = `
  <h1>Choose a company</h1>
  <p>This connection will read the sales data of the company you pick.</p>
  <div id="companies">Loading…</div>
  <p class="error" id="error" role="alert"></p>
`;

const SELECT_COMPANY_SCRIPT = `
  const list = document.getElementById("companies");
  async function choose(organizationId) {
    try {
      await post("/organization/set-active", { organizationId });
      follow(await post("/oauth2/continue", { postLogin: true }));
    } catch (error) { showError(error.message); }
  }
  (async () => {
    const response = await fetch("/api/auth/organization/list");
    const companies = response.ok ? await response.json() : [];
    if (companies.length === 0) { list.textContent = ""; showError("You are not a member of any company."); return; }
    // One company: nothing to choose.
    if (companies.length === 1) { list.textContent = "Using " + companies[0].name + "…"; return choose(companies[0].id); }
    list.textContent = "";
    for (const company of companies) {
      const button = document.createElement("button");
      button.type = "button"; button.className = "secondary"; button.textContent = company.name;
      button.addEventListener("click", () => choose(company.id));
      list.append(button);
    }
  })();
`;

const CONSENT_BODY = `
  <h1>Allow access?</h1>
  <p><strong id="client"></strong> wants to read your Stockroom sales data and your company's member list, and to record new orders for your company. It cannot change or delete existing data.</p>
  <p>Requested access: <code id="scopes"></code></p>
  <button id="allow" type="button">Allow</button>
  <button id="deny" type="button" class="secondary">Deny</button>
  <p class="error" id="error" role="alert"></p>
`;

const CONSENT_SCRIPT = `
  const params = new URLSearchParams(location.search);
  // textContent, never innerHTML: these values come from the client.
  let client = params.get("client_id") || "An app";
  try { client = new URL(client).host; } catch {}
  document.getElementById("client").textContent = client;
  document.getElementById("scopes").textContent = params.get("scope") || "default";
  async function answer(accept) {
    document.getElementById("allow").disabled = document.getElementById("deny").disabled = true;
    try { follow(await post("/oauth2/consent", { accept })); }
    catch (error) { showError(error.message); document.getElementById("allow").disabled = document.getElementById("deny").disabled = false; }
  }
  document.getElementById("allow").addEventListener("click", () => answer(true));
  document.getElementById("deny").addEventListener("click", () => answer(false));
`;

const PAGES: Record<string, { title: string; body: string; script: string }> = {
  "/sign-in": { title: "Sign in", body: SIGN_IN_BODY, script: SIGN_IN_SCRIPT },
  "/select-company": { title: "Choose a company", body: SELECT_COMPANY_BODY, script: SELECT_COMPANY_SCRIPT },
  "/consent": { title: "Allow access", body: CONSENT_BODY, script: CONSENT_SCRIPT },
};

// Returns the page for this path, or null if the path is not one of them.
export function renderPage(pathname: string): Response | null {
  const page = PAGES[pathname];
  if (!page) return null;
  // A fresh nonce per response: only our own inline script and style may run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom sales</title><style nonce="${nonce}">${STYLE}</style></head>
<body><main>${page.body}</main><script nonce="${nonce}">${HELPERS}${page.script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      // No other site may frame these pages (stops clickjacking on Allow).
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

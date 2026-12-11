// The small pages of the sign-in flow, served by the Worker itself:
//   /sign-in            sign in or create an account (email and password)
//   /select-company     pick which company this connection acts for
//   /consent            allow or deny the app (Claude, ChatGPT) access
// and one outside it:
//   /accept-invitation  accept an invitation made with the invite_member tool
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
  <p>to connect Stockroom Inventory (learn-mcp-step-21).</p>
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
  <p>This connection will work with the stock, suppliers and purchase orders of the company you pick.</p>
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
  <p><strong id="client"></strong> wants to use Stockroom for you, in the company you pick next.</p>
  <ul>
    <li><code>inventory:read</code>: read your company's stock, suppliers, purchase orders and plan.</li>
    <li><code>inventory:write</code>: record stock movements and shelf counts, and create and receive purchase orders.</li>
    <li><code>inventory:admin</code>: if you are a manager (an owner or admin of the company), manager actions such as approving or cancelling purchase orders, changing products and settings, and inviting or removing members.</li>
    <li><code>offline_access</code>: stay connected without signing in again every hour.</li>
  </ul>
  <p>Approving or cancelling a purchase order and removing a member ask you to type a word to confirm it first. Your role in the company still decides what you may do: this access never makes staff a manager.</p>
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

// /accept-invitation?id=...: the link invite_member gives an admin to send on.
// It is not part of the OAuth flow, so it calls the auth API without oauth_query.
// Better Auth's own endpoints do every check: the invitation exists, is pending and
// unexpired, and its email is the signed-in user's (the email is not verified in
// this step, so the secret link is the proof; see TENANCY.md, section 6).
const INVITATION_BODY = `
  <h1 id="title">Join a company</h1>
  <p id="intro">Loading your invitation…</p>
  <form id="form" class="hidden">
    <div id="name-row" class="hidden">
      <label for="name">Your name</label>
      <input id="name" name="name" autocomplete="name" maxlength="100">
    </div>
    <label for="email">Email (the one you were invited with)</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password (at least 10 characters)</label>
    <input id="password" name="password" type="password" autocomplete="current-password" minlength="10" required>
    <button id="submit" type="submit">Sign in</button>
    <button class="link" id="toggle" type="button">New here? Create an account</button>
  </form>
  <div id="answer" class="hidden">
    <button id="accept" type="button">Accept and join</button>
    <button id="reject" type="button" class="secondary">Decline</button>
  </div>
  <button id="signout" type="button" class="secondary hidden">Sign in with a different email</button>
  <p class="error" id="error" role="alert"></p>
`;

const INVITATION_SCRIPT = `
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  const intro = document.getElementById("intro"), form = document.getElementById("form");
  const show = (id, visible) => document.getElementById(id).classList.toggle("hidden", !visible);
  async function auth(path, body) {
    const response = await fetch("/api/auth" + path, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error((data && data.message) || "Something went wrong. Please try again.");
    return data;
  }
  async function load() {
    showError(""); show("form", false); show("answer", false); show("signout", false);
    if (!invitationId) { intro.textContent = "This link has no invitation in it. Ask your admin for a new one."; return; }
    const session = await auth("/get-session");
    if (!session) { intro.textContent = "Sign in, or create an account, with the email you were invited with."; show("form", true); return; }
    try {
      const invitation = await auth("/organization/get-invitation?id=" + encodeURIComponent(invitationId));
      // textContent only: these values were typed by people.
      intro.textContent = invitation.inviterEmail + " invited you to join " + invitation.organizationName + " as " + invitation.role + ".";
      show("answer", true);
    } catch (error) {
      intro.textContent = "Signed in as " + session.user.email + ".";
      showError(error.message + " If you were invited with another email, sign in with that one.");
      show("signout", true);
    }
  }
  let creating = false;
  document.getElementById("toggle").addEventListener("click", () => {
    creating = !creating;
    show("name-row", creating);
    document.getElementById("name").required = creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = form.email.value.trim(), password = form.password.value;
    try {
      if (creating) await auth("/sign-up/email", { name: form.name.value.trim(), email, password });
      else await auth("/sign-in/email", { email, password });
      await load();
    } catch (error) { showError(error.message); }
  });
  document.getElementById("accept").addEventListener("click", async () => {
    try {
      await auth("/organization/accept-invitation", { invitationId });
      show("answer", false);
      intro.textContent = "Done: you are now a member. To use this company in Claude or ChatGPT, disconnect and reconnect the Stockroom app there, and pick it on the company page.";
    } catch (error) { showError(error.message); }
  });
  document.getElementById("reject").addEventListener("click", async () => {
    try {
      await auth("/organization/reject-invitation", { invitationId });
      show("answer", false);
      intro.textContent = "You declined the invitation.";
    } catch (error) { showError(error.message); }
  });
  document.getElementById("signout").addEventListener("click", async () => {
    try { await auth("/sign-out", {}); await load(); } catch (error) { showError(error.message); }
  });
  load().catch((error) => showError(error.message));
`;

// Step 20: the pages Stripe's checkout returns to, and the privacy policy and terms the directories ask for.
// They say what happened; they never change a plan (only Stripe's signed webhook does).
const DONE_BODY = `
  <h1>Payment sent to Stripe</h1>
  <p>Thank you. Your company's plan changes as soon as Stripe confirms the payment, usually within a few seconds.</p>
  <p>Go back to the chat and ask "What is my plan?" to check. You can close this tab.</p>`;
const CANCELLED_BODY = `
  <h1>Upgrade cancelled</h1>
  <p>Nothing was charged and your plan did not change. You can close this tab and ask for a new upgrade link in the chat at any time.</p>`;
const PRIVACY_BODY = `
  <h1>Privacy policy</h1>
  <p>Stockroom Inventory (a bootcamp project, test mode only) keeps the least data it needs to work for your company.</p>
  <p><strong>What we store.</strong> Your account (name, email, a hashed password) and your company membership; your company's inventory records
  (products, suppliers, stock movements, purchase orders) that you or your team add; one audit row per tool call (who, which tool, when, the outcome; never the
  arguments or results); your plan and Stripe's IDs for your subscription. Card details go to Stripe only and never reach this server.</p>
  <p><strong>Where.</strong> Cloudflare (the server, sign-in data) and Neon (inventory data), with every company's rows kept apart by
  row-level security. Payments are handled by Stripe.</p>
  <p><strong>What the AI sees.</strong> Only the results of the tools you or your assistant call, for your own company.</p>
  <p><strong>Sharing.</strong> We do not sell or share your data. Nothing is used to train models.</p>
  <p><strong>Deletion.</strong> Ask your company's admin, or contact the operator through the repository's issues page, and your account and
  company data are deleted within 30 days.</p>`;
const TERMS_BODY = `
  <h1>Terms of use</h1>
  <p>Stockroom Inventory is a bootcamp project offered as is, without warranty, and runs Stripe in test mode: no real payment is taken.</p>
  <p>Each company's plan sets a monthly limit of units (one per tool call). Paid plans renew monthly until cancelled; a cancelled
  plan returns to the Free plan's limits at once.</p>
  <p>Do not use it to store data you are not allowed to share with the operator, or to try to reach another company's data.</p>`;

const PAGES: Record<string, { title: string; body: string; script: string }> = {
  "/billing/done": { title: "Payment sent", body: DONE_BODY, script: "" },
  "/billing/cancelled": { title: "Upgrade cancelled", body: CANCELLED_BODY, script: "" },
  "/privacy": { title: "Privacy policy", body: PRIVACY_BODY, script: "" },
  "/terms": { title: "Terms of use", body: TERMS_BODY, script: "" },
  "/sign-in": { title: "Sign in", body: SIGN_IN_BODY, script: SIGN_IN_SCRIPT },
  "/select-company": { title: "Choose a company", body: SELECT_COMPANY_BODY, script: SELECT_COMPANY_SCRIPT },
  "/consent": { title: "Allow access", body: CONSENT_BODY, script: CONSENT_SCRIPT },
  "/accept-invitation": { title: "Join a company", body: INVITATION_BODY, script: INVITATION_SCRIPT },
};

// Step 20: a one-message page (an upgrade link that cannot be used, say). The text is escaped: it is ours, but a
// page that prints a variable must never be able to print markup.
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export function statusPage(title: string, message: string, status: number): Response {
  const response = htmlPage({ title: escapeHtml(title), body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`, script: "" });
  return new Response(response.body, { status, headers: response.headers });
}

// Returns the page for this path, or null if the path is not one of them.
export function renderPage(pathname: string): Response | null {
  const page = PAGES[pathname];
  if (!page) return null;
  return htmlPage(page);
}

function htmlPage(page: { title: string; body: string; script: string }): Response {
  // A fresh nonce per response: only our own inline script and style may run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom Inventory</title><style nonce="${nonce}">${STYLE}</style></head>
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

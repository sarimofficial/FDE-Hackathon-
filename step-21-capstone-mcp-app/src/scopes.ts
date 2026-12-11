// Step 16: OAuth scopes, one per kind of power, checked per tool.
//
// Two different questions are asked on every call, and both must say yes:
// 1. The scope (this file): what did the PERSON ALLOW THIS CLIENT APP to do for them when they connected? It is
//    written into the access token's `scope` claim at consent time and checked by the SDK's requireScopes before
//    the tool runs. A read-only reporting app can be given inventory:read alone, and then no write tool works for it,
//    whoever the person is.
// 2. The role (src/tenancy/context.ts and adminOnly in src/server.ts): what may THIS PERSON do in THIS COMPANY
//    right now? It is read from D1 on every request, so a removal or a demotion applies on the next call, even
//    though the token (and its scopes) live for up to an hour.
// A scope never grants a role: inventory:admin in a member's token still meets the admin check and is refused.
// And a role never widens a token: an admin whose app holds only inventory:read cannot write through that app.
import { requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

export const SCOPES = {
  read: "inventory:read", // read the company's stock, suppliers and purchase orders
  write: "inventory:write", // change them: stock movements, counts, purchase orders
  admin: "inventory:admin", // the manager-only tools (catalog, approvals, members, settings, plan); the role is checked too
} as const;

export const INVENTORY_SCOPES = [SCOPES.read, SCOPES.write, SCOPES.admin] as const;

// The tools that are refused to anyone whose role is not admin. They also need inventory:admin in the token.
export const ADMIN_TOOLS = new Set([
  "add_product",
  "update_product",
  "add_supplier",
  "approve_purchase_order",
  "cancel_purchase_order",
  "list_company_members",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "upgrade_plan", // only an owner or admin may pay for the company
]);

// The scopes a tool needs: inventory:read or inventory:write by its readOnlyHint, plus inventory:admin for an admin tool.
export function scopesFor(tool: string, readOnly: boolean): [string, ...string[]] {
  const base = readOnly ? SCOPES.read : SCOPES.write;
  return ADMIN_TOOLS.has(tool) ? [base, SCOPES.admin] : [base];
}

export function scopeChallengeFor(tool: string, readOnly: boolean): ScopeChallengeHandler {
  return requireScopes(...scopesFor(tool, readOnly));
}

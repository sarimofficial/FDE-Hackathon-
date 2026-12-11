// Step 16: the person confirms every destructive or irreversible tool by typing a named word.
//
// Two ways to ask, one seal:
// 1. Elicitation (protocol 2026-07-28, client declares elicitation): the tool answers `input_required` with a form
//    that asks the person to type the word (REMOVE, PUBLISH...), plus a sealed `requestState`. The client shows
//    the form, then calls the same tool again with the person's answer and the state, unchanged.
// 2. The two-call fallback (every other client, including today's Claude and ChatGPT): the tool answers with a
//    "confirmation needed" error that carries a sealed confirmation_token. The model asks the person to type the
//    word, then calls the tool again with the same arguments, the token and what the person typed.
//
// The seal is the SDK's createRequestStateCodec (HMAC-SHA256 with the CONFIRMATION_KEY Wrangler secret):
// - the payload (ConfirmState) names the tool, a digest of its arguments, the word and a one-time nonce;
// - bindValue() below is EXACTLY what the bind function puts in: "stockroom-confirm|org:<orgId>|user:<userId>",
//   from the verified token, never from the request. The codec stores only an HMAC tag of it;
// - the codec adds an expiry five minutes ahead.
// So the state is refused when it is missing (the form is asked again), changed (the MAC fails), expired, made for
// another person or another company (the bind tag fails), made for another tool or other arguments (the payload
// check below), or used before (the nonce is spent in the person's UserState object). The state is signed, not
// encrypted: a client can read it, so it holds no secret and no personal data, only IDs and a digest.
//
// The form asks only for the typed word. It never asks for a password, a token or a payment detail (the
// elicitation specification forbids those in form mode).
import {
  type CallToolResult,
  createRequestStateCodec,
  inputRequired,
  type InputRequiredResult,
  inputResponse,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

export const CONFIRM_KEY = "confirm_action"; // the key of the one input request
export const CONFIRM_TTL_SECONDS = 5 * 60;
export const MIN_KEY_LENGTH = 32;

export interface ConfirmState {
  v: 1;
  tool: string;
  args: string; // SHA-256 of the canonical arguments, without the confirmation fields
  word: string;
  nonce: string;
}

export interface Who {
  orgId: string;
  userId: string;
}

// Exactly what the bind function puts in. Company and person come from the verified tenant context.
export function bindValue(who: Who): string {
  return `stockroom-confirm|org:${who.orgId}|user:${who.userId}`;
}

export function confirmationCodec(key: string, who: Who, ttlSeconds = CONFIRM_TTL_SECONDS): RequestStateCodec<ConfirmState> {
  return createRequestStateCodec<ConfirmState>({ key, ttlSeconds, bind: () => bindValue(who) });
}

// The fields a destructive tool adds to its input schema for the two-call fallback.
export const ConfirmationFields = {
  confirmation_token: z
    .string()
    .min(20)
    .max(2000)
    .optional()
    .describe("Only on the second call: the confirmation_token from the first call's answer, unchanged."),
  confirm: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .optional()
    .describe("Only with confirmation_token: exactly what the user typed to confirm. Never fill it in yourself."),
};

const ConfirmAnswer = z.object({ confirm: z.string().trim().min(1).max(40) });

// A digest of what the call will do: the arguments in a fixed order, without the confirmation fields.
export async function argsDigest(args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _token, confirm: _confirm, ...rest } = args;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(rest)));
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// Form-mode elicitation only for a client that declares it on THIS request (the 2026-07-28 envelope).
// `"elicitation": {}` means form mode. Older clients have no envelope and get the two-call fallback.
export function clientCanElicitForm(ctx: Pick<ServerContext, "mcpReq"> | undefined): boolean {
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  if (envelope?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") return false;
  const capabilities = envelope["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: Record<string, unknown> } | undefined;
  const elicitation = capabilities?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  return Object.keys(elicitation).length === 0 || "form" in elicitation;
}

// Step 20: URL-mode elicitation (sending the person to a page such as Stripe Checkout) only for a client that declares
// it on THIS request: `"elicitation": { "url": {} }`. Form mode alone (`{}` or `{ "form": {} }`) is not enough.
export function clientCanElicitUrl(ctx: Pick<ServerContext, "mcpReq"> | undefined): boolean {
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  if (envelope?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") return false;
  const capabilities = envelope["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: Record<string, unknown> } | undefined;
  const elicitation = capabilities?.elicitation;
  return !!elicitation && typeof elicitation === "object" && "url" in elicitation;
}

export interface ConfirmRequest {
  tool: string;
  args: Record<string, unknown>;
  ctx: ServerContext;
  word: string; // what the person must type, such as REMOVE
  action: string; // what will happen, in plain words, shown in the form and the fallback answer
  // Step 20: what to say after the action instead of "This cannot be undone." (a cost confirmation is not destructive).
  note?: string;
}

export interface ConfirmDeps {
  codec: RequestStateCodec<ConfirmState> | null; // null when the key is missing: every confirmation fails closed
  // Spends a nonce in the person's UserState object; false when it was spent before.
  redeem: (nonce: string, expiresAtMs: number) => Promise<boolean>;
  now?: () => number;
}

export type ConfirmOutcome = { go: true } | { go: false; result: CallToolResult | InputRequiredResult };

function stop(confirmation: "refused" | "cancelled" | "needed", text: string, extra: Record<string, unknown> = {}): ConfirmOutcome {
  return { go: false, result: { isError: true, content: [{ type: "text", text }], structuredContent: { confirmation, ...extra } } };
}

const matches = (typed: string, word: string) => typed.trim().toUpperCase() === word.toUpperCase();

// Decides one call of a destructive tool: go ahead, ask, or refuse. Nothing has changed when it says no.
export async function confirmFirst(request: ConfirmRequest, deps: ConfirmDeps): Promise<ConfirmOutcome> {
  const { tool, args, ctx, word, action } = request;
  const nothing = "Nothing was changed.";
  if (!deps.codec) return stop("refused", `Confirmations are not set up on this server, so ${tool} cannot run. ${nothing}`);
  const digest = await argsDigest(args);
  const now = deps.now ?? Date.now;

  // (a) The elicitation retry. The SDK has already checked the state's seal, expiry and binding (the
  //     requestState.verify hook in src/server.ts): a state that fails any of them never reaches this code.
  const state = ctx.mcpReq.requestState<ConfirmState>();
  if (state !== undefined) {
    if (state.tool !== tool || state.args !== digest) {
      return stop("refused", `This confirmation was for a different action (another tool or other arguments). ${nothing}`);
    }
    const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
    if (answer.kind !== "elicit") return ask(request, deps, digest, now); // missing answer: ask again, with a fresh state
    if (answer.action !== "accept") return stop("cancelled", `The user did not confirm. ${nothing}`);
    const typed = ConfirmAnswer.safeParse(answer.content);
    if (!typed.success || !matches(typed.data.confirm, state.word)) {
      return stop("refused", `The confirmation did not match: the user must type ${state.word}. ${nothing}`);
    }
    return spend(state, deps, now);
  }

  // (b) The fallback's second call.
  const token = typeof args.confirmation_token === "string" ? args.confirmation_token : undefined;
  if (token !== undefined) {
    let sealed: ConfirmState;
    try {
      sealed = await deps.codec.verify(token, ctx);
    } catch (error) {
      const reason = (error as Error).message;
      const why =
        reason === "expired"
          ? `This confirmation has expired (it lasts ${CONFIRM_TTL_SECONDS / 60} minutes). Call ${tool} again without confirmation_token for a new one.`
          : reason === "bind"
            ? "This confirmation was made for another person or another company, so it cannot be used here."
            : "This confirmation token is not valid: it was changed or made up.";
      return stop("refused", `${why} ${nothing}`, { reason: reason === "expired" || reason === "bind" ? reason : "invalid" });
    }
    if (sealed.tool !== tool || sealed.args !== digest) {
      return stop("refused", `This confirmation was for a different action (another tool or other arguments). ${nothing}`, { reason: "changed" });
    }
    const typed = typeof args.confirm === "string" ? args.confirm : "";
    if (!matches(typed, sealed.word)) {
      return stop("refused", `The confirmation did not match: ask the user to type ${sealed.word}, and pass exactly what they typed as confirm. ${nothing}`, {
        reason: "word",
      });
    }
    return spend(sealed, deps, now);
  }

  // (c) The first call: ask.
  return ask(request, deps, digest, now);
}

// The spent nonce is kept for TWO lifetimes from now. The seal's own expiry is at most one lifetime (plus the codec's
// rounding to whole seconds) after it was minted, and minting was before now, so the nonce is always remembered
// until well after the state stops verifying: a used confirmation can never come back to life.
async function spend(state: ConfirmState, deps: ConfirmDeps, now: () => number): Promise<ConfirmOutcome> {
  const fresh = await deps.redeem(state.nonce, now() + 2 * CONFIRM_TTL_SECONDS * 1000);
  if (!fresh) return stop("refused", "This confirmation was already used. Nothing more was changed.", { reason: "reused" });
  return { go: true };
}

async function ask(request: ConfirmRequest, deps: ConfirmDeps, digest: string, now: () => number): Promise<ConfirmOutcome> {
  const { tool, ctx, word, action } = request;
  const note = request.note ?? "This cannot be undone.";
  const state: ConfirmState = { v: 1, tool, args: digest, word, nonce: crypto.randomUUID() };
  const sealed = await deps.codec!.mint(state, ctx);
  if (clientCanElicitForm(ctx)) {
    const result = inputRequired({
      inputRequests: {
        [CONFIRM_KEY]: inputRequired.elicit({
          message: `${action} ${note} Type ${word} to confirm.`,
          requestedSchema: z.object({ confirm: z.string().min(1).max(40).describe(`Type ${word} to confirm`) }),
        }),
      },
      requestState: sealed,
    });
    return { go: false, result };
  }
  const expiresAt = new Date(now() + CONFIRM_TTL_SECONDS * 1000).toISOString();
  return stop(
    "needed",
    `CONFIRMATION NEEDED. Nothing was changed yet. ${action} ${note} Ask the user to type ${word} to confirm. ` +
      `Only if they do, call ${tool} again with exactly the same arguments plus confirmation_token (below) and confirm set to ` +
      `exactly what the user typed. Do not type it for them. The token works once, only for this user in this company, ` +
      `until ${expiresAt}.\nconfirmation_token: ${sealed}`,
    { tool, confirm_word: word, confirmation_token: sealed, expires_at: expiresAt },
  );
}

// The two embedders for the Node scripts (scripts/embed.mjs, scripts/eval-retrieval.mjs,
// scripts/compare-search.mjs), matching src/embeddings.ts in the Worker:
// - real: bge-m3 on Workers AI over its REST API, with WORKERS_AI_API_TOKEN and
//   CLOUDFLARE_ACCOUNT_ID from the git-ignored .env.ai. Nothing secret is printed.
// - test: the offline test lexicon, the same file the Worker's tests use.
import { DIMENSIONS, TEST_MODEL, testEmbed } from "../src/retrieval/lexicon.ts";

export const BGE_M3 = "@cf/baai/bge-m3";
export { DIMENSIONS, TEST_MODEL };

const BATCH = 50;

export function fail(message) {
  console.error(message);
  process.exit(1);
}

// Returns { model, embed(texts) -> Promise<number[][]> }.
export function embedderFor(kind) {
  if (kind === "test") {
    return { model: TEST_MODEL, embed: async (texts) => check(TEST_MODEL, texts, texts.map(testEmbed)) };
  }
  if (kind !== "real") fail("--embedder is real or test.");
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) fail("Set WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env.ai (see .env.ai.example).");
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_M3}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !body.success) {
          fail(`Workers AI refused the request (HTTP ${response.status}): ${JSON.stringify(body.errors ?? body).slice(0, 300)}`);
        }
        vectors.push(...body.result.data);
      }
      return check(BGE_M3, texts, vectors);
    },
  };
}

// Fails loudly rather than use a broken vector (a wrong count pairs a vector with
// the wrong text; a wrong length can never be compared).
function check(model, texts, vectors) {
  if (vectors.length !== texts.length) fail(`${model} returned ${vectors.length} embeddings for ${texts.length} texts.`);
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every(Number.isFinite)) {
      fail(`${model} returned a bad embedding for text ${i + 1} (${Array.isArray(v) ? v.length : "no"} numbers; expected ${DIMENSIONS}).`);
    }
  });
  return vectors;
}

// Cosine similarity, the same number pgvector gives as 1 - (a <=> b).
export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

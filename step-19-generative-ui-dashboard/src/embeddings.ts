// Turning text into embeddings (book field guide F4).
//
// One interface, two embedders:
// - bge-m3 on Workers AI (@cf/baai/bge-m3), through the Worker's AI binding: the real
//   model, 1,024 numbers per text.
// - test-lexicon-v2 (src/retrieval/lexicon.ts): deterministic and offline, for tests
//   and CI. Chosen when the EMBEDDINGS variable is "test" (vitest.config.ts sets it).
//
// A question and the passages it is compared with MUST come from the same model.
// Each model has its own "map" of meaning: bge-m3's number 17 and the test lexicon's
// number 17 mean unrelated things, so comparing across models gives a similarity that
// means nothing. That is why every stored vector records its model, and a search
// refuses to compare a question with passages from another model.
import { DIMENSIONS, TEST_MODEL, testEmbed } from "./retrieval/lexicon";

export const BGE_M3 = "@cf/baai/bge-m3";
export { DIMENSIONS, TEST_MODEL };

export interface Embedder {
  model: string;
  embed(texts: string[]): Promise<number[][]>;
}

// Fails loudly rather than store or search with a broken vector: a wrong count would
// pair a vector with the wrong passage, and a wrong length could never be compared.
export function checkVectors(model: string, texts: string[], vectors: unknown): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} embeddings for ${texts.length} texts.`);
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      throw new Error(`${model} returned an embedding of ${Array.isArray(vector) ? vector.length : "no"} numbers for text ${i + 1}; expected ${DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${model} returned an embedding with a value that is not a finite number for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

// Workers AI accepts a batch of texts per call; keep batches modest.
const BATCH = 50;

export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const result = (await ai.run(BGE_M3, { text: batch })) as { data?: unknown };
        out.push(...checkVectors(BGE_M3, batch, result.data));
      }
      return out;
    },
  };
}

export const testEmbedder: Embedder = {
  model: TEST_MODEL,
  async embed(texts) {
    return checkVectors(TEST_MODEL, texts, texts.map(testEmbed));
  },
};

// The Worker's choice. EMBEDDINGS is not a wrangler.jsonc var, so production always
// uses the real model; only the test config sets it.
export function embedderFor(env: { AI: Ai }): Embedder {
  const mode = (env as { EMBEDDINGS?: unknown }).EMBEDDINGS;
  return mode === "test" ? testEmbedder : workersAiEmbedder(env.AI);
}

// pgvector reads a vector from text like "[0.1,0.2,...]"; it is sent as a $n
// parameter, never pasted into the SQL.
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

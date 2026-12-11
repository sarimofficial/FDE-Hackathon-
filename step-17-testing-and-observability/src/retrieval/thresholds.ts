// Below these similarities (1 - cosine distance) the best match is not close enough
// to trust, and the search abstains instead (book lesson 19.15). One place, per
// model, because each model spreads similarities differently.
//
// The Worker's tools (src/policies.ts) and the question set
// (scripts/eval-retrieval.mjs) both read this file, so the threshold the eval
// measures is the threshold users get. Tune it with
// `npm run eval:retrieval -- --embedder real`, never by feel.
//
// Keys are model names written out, because this file imports nothing (Node runs the
// eval script on it directly). They must match BGE_M3 in src/embeddings.ts and
// TEST_MODEL in src/retrieval/lexicon.ts; the eval script fails if one is missing.
export const THRESHOLDS: Record<string, { policies: number; products: number }> = {
  // Policies 0.55, set from the question set with the real model (step 08, prompt 7,
  // 9 Dec 2026): right answers scored 0.682 and up, off-topic questions at most 0.476.
  // The book's starting 0.5 passed too, but only 0.024 above the off-topic peak;
  // 0.55 leaves room on both sides. 0.6 and 0.65 also passed this set, but real
  // questions are fuzzier than these twelve, so the lower value keeps recall.
  "@cf/baai/bge-m3": { policies: 0.55, products: 0.5 },
  // Policies 0.2, set from the question set: the lowest right answer scored 0.291 and
  // the highest off-topic question 0.037 (step 08, prompt 7). This tunes the TEST
  // embedder only; it says nothing about bge-m3.
  "test-lexicon-v2": { policies: 0.2, products: 0.3 },
};

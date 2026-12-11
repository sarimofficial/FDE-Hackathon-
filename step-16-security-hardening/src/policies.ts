// Search by meaning over the company's sales policies and product descriptions
// (book lessons 19.13 to 19.16, field guide F4).
//
// Every query here runs inside forTenant (src/tenant.ts), so forced row-level
// security already limits it to the caller's company. Each one ALSO filters by
// org_id = $1 itself (defence in depth, checked by the query check in
// test/data-matrix.test.ts), with $1 always the verified company, never tool input.
//
// The question is embedded BEFORE the transaction opens, so no database connection is
// held open while Workers AI works.
import type { Client } from "pg";
import { toVectorLiteral, type Embedder } from "./embeddings";
import { THRESHOLDS } from "./retrieval/thresholds";

// The per-model thresholds live in src/retrieval/thresholds.ts, shared with the
// question set (scripts/eval-retrieval.mjs).
export { THRESHOLDS };

export const TOP_PASSAGES = 3;

// The book's abstain message: tells the model what to do, not just what happened.
export const ABSTAIN_MESSAGE =
  "No policy passage is close enough to this question. Say that the policies do not answer it, " +
  "and do not answer from general knowledge or guess a rule. Suggest the user check with whoever in their " +
  "company sets the policy.";

export const NO_POLICIES_MESSAGE =
  "This company has no sales policies loaded yet, so there is nothing to search. Say so, and do not " +
  "answer from general knowledge. A company admin can add one with add_policy_document.";

export const NO_PRODUCT_MATCH_MESSAGE =
  "No product description is close enough to this request. Say that no product fits, and do not suggest " +
  "products that are not listed.";

// Thrown when stored vectors come from another model than the one embedding the
// question: their numbers are on different "maps" and must never be compared.
export class ModelMismatchError extends Error {
  constructor(what: string, stored: string[], current: string) {
    super(
      `The ${what} were embedded with ${stored.join(", ")}, but this server embeds questions with ${current}. ` +
        "Comparing the two would give meaningless results, so nothing was searched. A company admin must reload " +
        "them with the current model (add_policy_document, or `npm run embed`).",
    );
  }
}

// ---------- Policies ----------

export const POLICY_MODELS_SQL = `SELECT embedding_model AS model, count(*)::int AS passages
  FROM public.policy_passages WHERE org_id = $1 GROUP BY embedding_model ORDER BY 1`;

// Ordered by distance alone, so an HNSW index (prompt 8) can serve it.
export const POLICY_SEARCH_SQL = `SELECT p.document_id AS document, d.title, p.line, p.content AS text,
         round((1 - (p.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
  FROM public.policy_passages p
  JOIN public.policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1 AND p.embedding_model = $3
  ORDER BY p.embedding <=> $2::vector
  LIMIT $4`;

export interface Passage {
  document: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

export interface PolicySearch {
  passages: Passage[];
  abstained: boolean;
  threshold: number;
  bestSimilarity: number | null;
  model: string;
  message: string | null;
}

export async function embedQuestion(embedder: Embedder, text: string): Promise<string> {
  const [vector] = await embedder.embed([text]);
  return toVectorLiteral(vector!);
}

// If the planner ever ranks through the shared HNSW index (migration 0010), it applies
// the company filter AFTER finding the nearest rows of ALL companies, and a company can
// get fewer passages than it has (1 of 3 in the prompt 8 lab). strict_order keeps
// scanning until enough of this company's rows are found, in exact distance order.
// SET LOCAL lasts only for this transaction, which forTenant opens for each call.
export const STRICT_VECTOR_SCAN_SQL = "SET LOCAL hnsw.iterative_scan = strict_order";

export async function searchPolicies(db: Client, orgId: string, model: string, questionVector: string): Promise<PolicySearch> {
  const threshold = THRESHOLDS[model]?.policies ?? 0.5;
  const stored = (await db.query<{ model: string; passages: number }>(POLICY_MODELS_SQL, [orgId])).rows;
  if (stored.length === 0) {
    return { passages: [], abstained: true, threshold, bestSimilarity: null, model, message: NO_POLICIES_MESSAGE };
  }
  if (!stored.some((row) => row.model === model)) {
    throw new ModelMismatchError("policy passages", stored.map((row) => row.model), model);
  }
  await db.query(STRICT_VECTOR_SCAN_SQL);
  const found = (await db.query<Passage>(POLICY_SEARCH_SQL, [orgId, questionVector, model, TOP_PASSAGES])).rows;
  const best = found[0]?.similarity ?? null;
  if (best === null || best < threshold) {
    // Return nothing: a weak "closest" rule stated confidently is worse than no answer.
    return { passages: [], abstained: true, threshold, bestSimilarity: best, model, message: ABSTAIN_MESSAGE };
  }
  // Keep only the passages above the threshold, so a weak third match is not cited.
  const passages = found.filter((passage) => passage.similarity >= threshold);
  return { passages, abstained: false, threshold, bestSimilarity: best, model, message: null };
}

// ---------- Products ----------

export const PRODUCT_MODELS_SQL = `SELECT description_model AS model, count(*)::int AS products
  FROM public.products WHERE org_id = $1 AND description_embedding IS NOT NULL GROUP BY description_model ORDER BY 1`;

export const FIND_PRODUCTS_SQL = `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         round((1 - (p.description_embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
  FROM public.products p
  JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 AND p.description_model = $3
  ORDER BY p.description_embedding <=> $2::vector
  LIMIT $4`;

export interface ProductMatch {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

export interface ProductSearch {
  products: ProductMatch[];
  abstained: boolean;
  threshold: number;
  model: string;
  message: string | null;
}

export async function findProducts(db: Client, orgId: string, model: string, vector: string, limit: number): Promise<ProductSearch> {
  const threshold = THRESHOLDS[model]?.products ?? 0.5;
  const stored = (await db.query<{ model: string }>(PRODUCT_MODELS_SQL, [orgId])).rows;
  if (stored.length === 0) {
    return {
      products: [],
      abstained: true,
      threshold,
      model,
      message: "No product descriptions have been embedded for this company yet, so search by meaning cannot run. Say so.",
    };
  }
  if (!stored.some((row) => row.model === model)) {
    throw new ModelMismatchError("product descriptions", stored.map((row) => row.model), model);
  }
  await db.query(STRICT_VECTOR_SCAN_SQL);
  const found = (await db.query<ProductMatch>(FIND_PRODUCTS_SQL, [orgId, vector, model, limit])).rows;
  const products = found.filter((product) => product.similarity >= threshold);
  return products.length === 0
    ? { products: [], abstained: true, threshold, model, message: NO_PRODUCT_MATCH_MESSAGE }
    : { products, abstained: false, threshold, model, message: null };
}

// ---------- Replacing one document (add_policy_document) ----------

export const DOCUMENT_EXISTS_SQL = "SELECT count(*)::int AS n FROM public.policy_documents WHERE org_id = $1 AND document_id = $2";
// Passages first, then the document, both by the company's own key: the old
// version's rules are gone before the new ones go in, so no stale rule survives.
export const DELETE_PASSAGES_SQL = "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2";
export const DELETE_DOCUMENT_SQL = "DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2";
export const INSERT_DOCUMENT_SQL = "INSERT INTO public.policy_documents (org_id, document_id, title, updated_at) VALUES ($1, $2, $3, now())";
export const INSERT_PASSAGE_SQL = `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
  VALUES ($1, $2, $3, $4, $5::vector, $6)`;

// Step 16: does the company already have this document? Then add_policy_document would REPLACE it (remove all of its
// rules), which the person must confirm first. The same reviewed query as the one replacePolicyDocument uses.
export async function policyDocumentExists(db: Client, orgId: string, documentId: string): Promise<boolean> {
  const { rows } = await db.query<{ n: number }>(DOCUMENT_EXISTS_SQL, [orgId, documentId]);
  return (rows[0]?.n ?? 0) > 0;
}

export interface Replaced {
  replaced: boolean;
  passages: number;
  // Other documents of this company embedded with another model: search skips them
  // (it never compares across models), so the admin should reload them.
  otherModels: { model: string; passages: number }[];
}

// Step 16: the document exists NOW, but the person was not asked to confirm a replace (it did not exist when the tool
// checked, before the slow embedding call). Thrown inside the transaction, so nothing is removed.
export class ReplaceNotConfirmedError extends Error {}

// Runs inside ONE forTenant write transaction: if any insert fails, forTenant rolls
// back and the previous version is still there, whole. mayReplace is true only when the person confirmed a replace:
// the existence check that decides it is made again here, inside the write, so a document added in between by
// someone else is never replaced without that confirmation.
export async function replacePolicyDocument(
  db: Client,
  orgId: string,
  document: { id: string; title: string; rules: { line: number; content: string }[] },
  vectors: string[],
  model: string,
  options: { mayReplace: boolean },
): Promise<Replaced> {
  if (vectors.length !== document.rules.length) throw new Error("One embedding per rule is required.");
  const existed = (await db.query<{ n: number }>(DOCUMENT_EXISTS_SQL, [orgId, document.id])).rows[0]!.n > 0;
  if (existed && !options.mayReplace) throw new ReplaceNotConfirmedError("The document was added while this call ran.");
  await db.query(DELETE_PASSAGES_SQL, [orgId, document.id]);
  await db.query(DELETE_DOCUMENT_SQL, [orgId, document.id]);
  await db.query(INSERT_DOCUMENT_SQL, [orgId, document.id, document.title]);
  for (const [i, rule] of document.rules.entries()) {
    await db.query(INSERT_PASSAGE_SQL, [orgId, document.id, rule.line, rule.content, vectors[i], model]);
  }
  const models = (await db.query<{ model: string; passages: number }>(POLICY_MODELS_SQL, [orgId])).rows;
  return { replaced: existed, passages: document.rules.length, otherModels: models.filter((row) => row.model !== model) };
}

// The test embedder, "test-lexicon-v2" (book field guide F4). It is NOT a model: it
// turns text into 1,024 numbers with a short fixed word list, the same way every
// time, with no network. Unit tests, the data matrix and CI use it, so they need no
// Cloudflare login and cost nothing. It checks the wiring (the company, citations,
// the threshold), never the quality of search by meaning: that is what the real
// model and `npm run eval:retrieval -- --embedder real` are for.
//
// How it works:
// - Words (and a few two-word phrases) in the CONCEPTS list map to one slot each, so
//   "refund", "money back" and "send back" all land on the same slot, the way a real
//   model puts words with the same meaning close together.
// - Every other word lands on a slot picked by a hash, at a lower weight, so two texts
//   that share unusual words still look a little alike.
// - The list is scaled to length 1, so cosine similarity is just a dot product.
//
// This file imports nothing, so the Worker, the tests and the Node scripts
// (scripts/embed.mjs, scripts/eval-retrieval.mjs) all use exactly the same code.

// Bump the version whenever CONCEPTS or the weights change: the vectors change, so
// rows embedded by an older version must be refused, not silently compared.
// v2 (step 08, prompt 5): product meanings added, bare "open" removed.
export const TEST_MODEL = "test-lexicon-v2";
export const DIMENSIONS = 1024;

// Slots 0..CONCEPT_SLOTS-1 are concepts; the rest are for hashed words.
const CONCEPT_SLOTS = 128;
const OTHER_WORD_WEIGHT = 0.35;

// Each line: one meaning, then the words and phrases that carry it.
const CONCEPTS: string[][] = [
  ["discount", "discounts", "off", "reduction", "markdown", "cheaper", "rebate", "concession"],
  ["new customer", "new customers", "first order", "first-time", "new buyer", "new account", "newcomer"],
  ["maximum", "max", "most", "biggest", "highest", "up to", "limit", "cap", "ceiling"],
  ["approval", "approve", "approved", "manager", "sign-off", "permission", "authorise", "authorize"],
  ["return", "returns", "returned", "send back", "bring back", "refund", "refunds", "money back", "exchange"],
  // Not bare "open": "when does the shop open" is not about opened goods.
  ["opened", "unsealed", "used", "seal", "broken seal"],
  ["damaged", "damage", "broken", "defective", "spoiled", "expired", "leaking", "faulty"],
  ["days", "day", "window", "within", "deadline", "period"],
  ["credit", "terms", "pay later", "net", "account", "on account", "credit limit"],
  ["invoice", "invoices", "bill", "billing", "payment", "pay", "paid", "due"],
  ["late", "overdue", "penalty", "fee", "interest", "surcharge"],
  ["bulk", "volume", "large order", "big order", "wholesale", "quantity", "cartons"],
  ["cash", "advance", "upfront", "prepaid", "prepayment", "in advance"],
  ["receipt", "proof", "invoice copy"],
  ["percent", "%", "percentage"],
  ["hold", "suspend", "stop", "block", "freeze"],
  ["delivery", "deliver", "shipping", "dispatch", "transport"],
  ["stack", "combine", "combined", "together", "on top"],
  // Product meanings, for find_products (the descriptions in migration 0009).
  ["tea", "chai", "doodh patti", "tea leaves"],
  ["flour", "atta", "roti", "rotis", "chapati", "chapatis", "paratha", "parathas", "wheat", "whole-wheat"],
  ["oil", "fry", "frying", "fried", "pakoras", "pakora"],
  ["sweet", "sweets", "sugar", "dessert", "desserts", "halwa", "mithai"],
  ["spice", "spices", "chilli", "turmeric", "haldi", "masala", "heat", "hot"],
  ["curry", "curries", "daal", "dal", "salan", "marinades"],
  ["rice", "basmati", "sella", "biryani", "pulao", "chawal"],
  ["ghee", "butter", "clarified butter"],
  ["ramadan", "iftar", "fast", "roza", "dates"],
  ["snack", "snacks"],
  ["restaurant", "restaurants", "catering", "hotel", "dhaba"],
];

const STOP_WORDS = new Set(
  "a an the of to for and or is are be can i we our my your you it this that what how do does on in at with by from as if any".split(" "),
);

const CONCEPT_OF = new Map<string, number>();
CONCEPTS.forEach((words, slot) => words.forEach((word) => CONCEPT_OF.set(word, slot)));

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\d)\s*%/g, "$1 %")
    .split(/[^a-z0-9%-]+/)
    .filter((word) => word && !STOP_WORDS.has(word));
}

// FNV-1a: a small, fixed hash, the same in every runtime.
function hash(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = words(text);
  for (let i = 0; i < tokens.length; i++) {
    const pair = i + 1 < tokens.length ? `${tokens[i]} ${tokens[i + 1]}` : "";
    if (pair && CONCEPT_OF.has(pair)) {
      vector[CONCEPT_OF.get(pair)!] += 1;
      i++;
      continue;
    }
    const token = tokens[i]!;
    if (CONCEPT_OF.has(token)) vector[CONCEPT_OF.get(token)!] += 1;
    else vector[CONCEPT_SLOTS + (hash(token) % (DIMENSIONS - CONCEPT_SLOTS))] += OTHER_WORD_WEIGHT;
  }
  const length = Math.hypot(...vector);
  // An empty or all-stop-word text has no direction; give it a fixed one so the
  // vector is still valid (it will simply match nothing well).
  if (length === 0) {
    vector[DIMENSIONS - 1] = 1;
    return vector;
  }
  return vector.map((value) => value / length);
}

// Cosine similarity, the same number pgvector gives as 1 - (a <=> b).
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

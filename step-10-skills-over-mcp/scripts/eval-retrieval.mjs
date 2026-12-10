// The retrieval question set (book lesson 19.16): does search_sales_policy still
// find the right rule, and still abstain when the policies don't answer?
//
//   npm run eval:retrieval -- --embedder real     (bge-m3 on Workers AI; needs .env.ai)
//   npm run eval:retrieval -- --embedder test     (offline; what CI runs)
//   options: --threshold 0.45   try another threshold without editing the code
//            --split document   embed whole documents instead of one rule each
//                               (a deliberately worse split, to see the eval fail)
//
// It needs no database: it splits policies/<set>/*.md with the same splitter as the
// Worker (src/retrieval/passages.ts), embeds the passages and questions, ranks by
// cosine similarity (the number pgvector's <=> gives), and then applies the SAME rule
// as searchPolicies in src/policies.ts with the SAME threshold
// (src/retrieval/thresholds.ts): keep the top three, drop any below the threshold,
// abstain if none is left. So a question counts as "found" only if the expected
// passage is among what the tool would actually return.
//
// Exit code 1 if either number is below evals/retrieval.json's passMark, so CI fails
// the build before a user sees a wrong citation.
import { readdirSync, readFileSync } from "node:fs";
import { cosine, embedderFor, fail } from "./embedders.mjs";
import { splitPolicy } from "../src/retrieval/passages.ts";
import { THRESHOLDS } from "../src/retrieval/thresholds.ts";

const TOP_PASSAGES = 3; // as src/policies.ts

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const embedder = embedderFor(arg("embedder", "test"));
const split = arg("split", "rule");
if (!["rule", "document"].includes(split)) fail("--split is rule or document.");
if (!THRESHOLDS[embedder.model]) fail(`src/retrieval/thresholds.ts has no threshold for ${embedder.model}.`);
const threshold = arg("threshold") === undefined ? THRESHOLDS[embedder.model].policies : Number(arg("threshold"));
if (!(threshold >= 0 && threshold <= 1)) fail("--threshold is a number from 0 to 1.");

// --- The question set ---------------------------------------------------------------
const evalSet = JSON.parse(readFileSync(new URL("../evals/retrieval.json", import.meta.url), "utf8"));
const questions = evalSet.questions;
const answerable = questions.filter((q) => q.expect !== "abstain");
const offTopic = questions.filter((q) => q.expect === "abstain");
for (const q of answerable) {
  if (typeof q.expect?.document !== "string" || !Number.isInteger(q.expect?.line)) fail(`Bad expect for "${q.question}".`);
}

// --- The passages, split exactly as the Worker splits them -------------------------
const passagesBySet = {};
for (const set of new Set(questions.map((q) => q.set))) {
  const folder = new URL(`../policies/${set}/`, import.meta.url);
  const passages = [];
  for (const file of readdirSync(folder).filter((f) => f.endsWith(".md")).sort()) {
    const document = file.replace(/\.md$/, "");
    const result = splitPolicy(readFileSync(new URL(file, folder), "utf8"));
    if (!result.ok) fail(`${set}/${file}: ${result.message}`);
    if (split === "rule") {
      for (const rule of result.document.rules) passages.push({ document, line: rule.line, text: rule.content });
    } else {
      // One passage per document: it can only be cited as "the whole document".
      passages.push({ document, line: 0, text: result.document.rules.map((r) => r.content).join(" ") });
    }
  }
  passagesBySet[set] = passages;
}

// Every passage of every set, then every question: two embedding calls in all.
const allPassages = Object.values(passagesBySet).flat();
const passageVectors = await embedder.embed(allPassages.map((p) => p.text));
allPassages.forEach((p, i) => (p.vector = passageVectors[i]));
const questionVectors = await embedder.embed(questions.map((q) => q.question));

// --- Score ---------------------------------------------------------------------------
const cite = (p) => `${p.document}:${p.line}`;
let found = 0;
let abstained = 0;
const expectedSimilarities = []; // the right passage's similarity, per answerable question
const offTopicBest = []; // the best similarity an off-topic question reached

console.log(`Model ${embedder.model}, threshold ${threshold}, split by ${split}, top ${TOP_PASSAGES}\n`);
questions.forEach((q, i) => {
  const ranked = passagesBySet[q.set]
    .map((p) => ({ ...p, similarity: cosine(questionVectors[i], p.vector) }))
    .sort((a, b) => b.similarity - a.similarity);
  const best = ranked[0];
  const returned = best.similarity < threshold ? [] : ranked.slice(0, TOP_PASSAGES).filter((p) => p.similarity >= threshold);
  const shown = ranked.slice(0, TOP_PASSAGES).map((p) => `${cite(p)} ${p.similarity.toFixed(3)}`).join(", ");

  let ok;
  let expected;
  if (q.expect === "abstain") {
    expected = "abstain";
    ok = returned.length === 0;
    if (ok) abstained++;
    offTopicBest.push(best.similarity);
  } else {
    expected = `${q.expect.document}:${q.expect.line}`;
    ok = returned.some((p) => cite(p) === expected);
    if (ok) found++;
    const right = ranked.find((p) => cite(p) === expected);
    if (right) expectedSimilarities.push(right.similarity);
  }
  const outcome = returned.length === 0 ? "abstained" : `returned ${returned.map(cite).join(", ")}`;
  console.log(`${ok ? "PASS" : "FAIL"}  [${q.set}] ${q.question}`);
  console.log(`      expected ${expected}; ${outcome}; top three: ${shown}`);
});

// --- Report --------------------------------------------------------------------------
const pass = evalSet.passMark;
console.log(`\nFound in the top three: ${found}/${answerable.length} (pass mark ${pass.found})`);
console.log(`Abstained when it should: ${abstained}/${offTopic.length} (pass mark ${pass.abstained})`);
// The numbers to tune the threshold by: it must sit above every off-topic question's
// best match and below every right answer's similarity.
if (expectedSimilarities.length > 0 && offTopicBest.length > 0) {
  const lowestRight = Math.min(...expectedSimilarities);
  const highestOffTopic = Math.max(...offTopicBest);
  console.log(`Lowest similarity of a right answer: ${lowestRight.toFixed(3)}; highest best match of an off-topic question: ${highestOffTopic.toFixed(3)}`);
  console.log(
    highestOffTopic < lowestRight
      ? `A threshold between ${highestOffTopic.toFixed(3)} and ${lowestRight.toFixed(3)} separates them on this set.`
      : "No single threshold separates them on this set: the ranking, not the threshold, needs work.",
  );
}

if (found < pass.found || abstained < pass.abstained) {
  console.error("\nRetrieval is below the pass mark.");
  process.exit(1);
}
console.log("\nRetrieval meets the pass mark.");

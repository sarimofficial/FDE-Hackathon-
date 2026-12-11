/// <reference types="vite/client" />
// Step 08, prompt 4: the embedders and the policy splitter. No database and no
// network: the test embedder is deterministic, and the real one is given a fake AI
// binding to prove it refuses bad vectors.
import { describe, expect, it } from "vitest";
import { BGE_M3, DIMENSIONS, checkVectors, embedderFor, testEmbedder, toVectorLiteral, workersAiEmbedder } from "../src/embeddings";
import { cosineSimilarity, testEmbed } from "../src/retrieval/lexicon";
import { splitPolicy } from "../src/retrieval/passages";
import { env } from "cloudflare:workers";

describe("test embedder (test-lexicon-v2)", () => {
  it("makes 1,024 numbers of length 1, the same every time", async () => {
    const [a, b] = await testEmbedder.embed(["Can I give a new customer 15% off?", "Can I give a new customer 15% off?"]);
    expect(a).toHaveLength(DIMENSIONS);
    expect(a).toEqual(b);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 10);
  });

  it("puts words with the same meaning close together", () => {
    const refund = testEmbed("How do I get my money back for a broken item?");
    const returns = testEmbed("Damaged goods are refunded in full.");
    const credit = testEmbed("Invoices are due 30 days after the invoice date.");
    expect(cosineSimilarity(refund, returns)).toBeGreaterThan(cosineSimilarity(refund, credit));
  });

  it("still gives a valid vector for text with no words it knows", () => {
    const v = testEmbed("   ");
    expect(v).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...v)).toBeCloseTo(1, 10);
  });

  it("is what the tests' Worker uses (EMBEDDINGS=test), never the AI binding", () => {
    expect(embedderFor(env).model).toBe("test-lexicon-v2");
  });
});

describe("bge-m3 embedder", () => {
  const fakeAi = (data: unknown) => ({ run: async () => ({ shape: [1, DIMENSIONS], data }) }) as unknown as Ai;
  const good = Array.from({ length: DIMENSIONS }, (_, i) => i / DIMENSIONS);

  it("returns the model's vectors when they are well formed", async () => {
    const embedder = workersAiEmbedder(fakeAi([good]));
    expect(embedder.model).toBe(BGE_M3);
    expect(await embedder.embed(["one"])).toEqual([good]);
  });

  it("fails loudly on a vector of the wrong length", async () => {
    await expect(workersAiEmbedder(fakeAi([good.slice(0, 768)])).embed(["one"])).rejects.toThrow(/768 numbers.*expected 1024/);
  });

  it("fails loudly when the count does not match the texts", async () => {
    await expect(workersAiEmbedder(fakeAi([good])).embed(["one", "two"])).rejects.toThrow(/1 embeddings for 2 texts/);
  });

  it("fails loudly on a value that is not a number", () => {
    const bad = [...good];
    bad[5] = Number.NaN;
    expect(() => checkVectors(BGE_M3, ["one"], [bad])).toThrow(/not a finite number/);
  });

  it("sends vectors to pgvector as text in a parameter", () => {
    expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});

describe("splitting a policy into passages", () => {
  it("makes one passage per numbered rule, cited by its number", () => {
    const split = splitPolicy("# Discount policy\n1. Up to 10% off.\n2. Never above 15%.\n\nNotes are ignored.\n");
    expect(split).toEqual({
      ok: true,
      document: { title: "Discount policy", rules: [{ line: 1, content: "Up to 10% off." }, { line: 2, content: "Never above 15%." }] },
    });
  });

  it("refuses a document with no title, no rules, a repeated number or too much text", () => {
    expect(splitPolicy("1. A rule.")).toMatchObject({ ok: false, message: /title/ });
    expect(splitPolicy("# Title\nJust prose.")).toMatchObject({ ok: false, message: /No numbered rules/ });
    expect(splitPolicy("# T\n1. a\n1. b")).toMatchObject({ ok: false, message: /appears twice/ });
    expect(splitPolicy("# T\n1. " + "x".repeat(8000))).toMatchObject({ ok: false, message: /limit is 8000/ });
  });

  it("splits every shipped policy file cleanly", async () => {
    const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files)).toHaveLength(6);
    for (const [path, text] of Object.entries(files)) {
      const split = splitPolicy(text);
      expect(split.ok, path).toBe(true);
    }
  });
});

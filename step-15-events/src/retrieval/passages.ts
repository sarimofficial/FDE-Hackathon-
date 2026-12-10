// Splits a policy document into passages, one per numbered rule (book lesson 19.13).
//
// A policy file looks like this:
//
//   # Discount policy
//   1. A salesperson may give any customer up to 10% off the list price.
//   2. ...
//
// The heading is the title; each "N. text" line is one passage, and N is the line it
// is cited by ("Discount policy, line 2"). Short rules are the right passage size for
// policies: one rule answers one question, and the citation points at it exactly. A
// whole document as one passage scored 7 of 10 on the book's question set; one
// passage per rule scored 10 of 10 (lesson 19.16).
//
// No imports: the Worker's add_policy_document tool and scripts/embed.mjs share it,
// so a document is split the same way whichever path loads it.

export const MAX_RULES = 30;
export const MAX_RULE_LENGTH = 1000;
export const MAX_DOCUMENT_LENGTH = 8000;

export interface Rule {
  line: number;
  content: string;
}

export interface PolicyDocument {
  title: string;
  rules: Rule[];
}

export type Split = { ok: true; document: PolicyDocument } | { ok: false; message: string };

const RULE = /^\s*(\d{1,3})[.)]\s+(.+?)\s*$/;
const HEADING = /^\s*#\s+(.+?)\s*$/;

// text: the document. title: used when the text has no "# heading".
export function splitPolicy(text: string, title?: string): Split {
  if (text.length > MAX_DOCUMENT_LENGTH) {
    return { ok: false, message: `The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_LENGTH}. Split it into smaller documents.` };
  }
  let heading = title?.trim() ?? "";
  const rules: Rule[] = [];
  const seen = new Set<number>();
  for (const raw of text.split(/\r?\n/)) {
    const h = HEADING.exec(raw);
    if (h && !heading) {
      heading = h[1]!;
      continue;
    }
    const r = RULE.exec(raw);
    if (!r) continue;
    const line = Number(r[1]);
    const content = r[2]!;
    if (line < 1 || line > 100) return { ok: false, message: `Rule number ${line} is out of range; number rules from 1 to 100.` };
    if (seen.has(line)) return { ok: false, message: `Rule ${line} appears twice; each rule needs its own number.` };
    if (content.length > MAX_RULE_LENGTH) return { ok: false, message: `Rule ${line} is longer than ${MAX_RULE_LENGTH} characters; split it into two rules.` };
    seen.add(line);
    rules.push({ line, content });
  }
  if (!heading) return { ok: false, message: 'The document needs a title (a first line like "# Discount policy").' };
  if (rules.length === 0) return { ok: false, message: 'No numbered rules found. Write each rule on its own line as "1. ...", "2. ...".' };
  if (rules.length > MAX_RULES) return { ok: false, message: `The document has ${rules.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.` };
  return { ok: true, document: { title: heading.slice(0, 120), rules } };
}

// Skills over MCP (step 10, book lesson 20.11): packaged know-how the server serves next
// to its tools. A skill is a folder with a SKILL.md and the files it points to. A client
// that supports the extension lists the skills (skills/list), reads one (skills/get plus
// resources/read for each file), checks every file against the digest we published and,
// before the model uses a skill, asks the user to approve it (lesson 20.12).
//
// What the SDK does for us (@modelcontextprotocol/server/ext/skills): it declares the
// extension, answers skills/list, skills/get and the skill:// reads, pages the list,
// and builds each entry's file manifest, digests, sizes and frontmatter (skillEntry).
// We never write those handlers ourselves.
//
// What we still decide, and so write here:
// - WHICH skills a caller may see. Every signed-in caller gets the shared review skill
//   plus their own company's playbook. The server is built once per request for one
//   verified caller (src/index.ts), so the playbook is read for that caller's company,
//   from the verified token, and never from anything the client sends: there is no URI,
//   argument or header that names another company, and the same URI gives each company
//   its own text.
// - The cache scope. Every answer is "private" with ttlMs 0: a shared cache must never
//   hand one company's skill list to another company, and a changed skill shows at once.
// - The files themselves, which live next to the tools they describe, in skills/.
import { type Skill, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { readPlaybook, renderPlaybookSkill } from "./playbook";
import reviewSkill from "../skills/monthly-sales-review/SKILL.md";
import reviewTemplate from "../skills/monthly-sales-review/references/summary-template.md";

// Every skill URI is skill://stockroom/<skill name>/<file>. The folder name is the skill's
// name (the SDK checks that they match).
export const SKILL_ORGANISATION = "stockroom";
export const SKILL_FILE = "SKILL.md";

// A skill this caller may see: its entry (what skills/list and skills/get send) and the
// text of each of its files, by path inside the skill's folder (what resources/read sends).
interface ServedSkill {
  entry: Skill;
  files: Record<string, string>;
}

// The shared skill. It is the same for every company and holds no company's data: the
// files are checked into skills/ and bundled into the Worker at deploy time (the "rules"
// entry in wrangler.jsonc turns .md files into strings, as it does for the widgets).
// Changing any file changes its digest, so a client that approved the old text asks the
// user again. The extension has no version field; the digests are the version.
async function sharedSkills(): Promise<ServedSkill[]> {
  const files = { [SKILL_FILE]: reviewSkill, "references/summary-template.md": reviewTemplate };
  return [{ entry: await skillEntry(`${SKILL_ORGANISATION}/monthly-sales-review`, files), files }];
}

// How the skills reach the caller's own company: the same read-only door the tools use
// (forTenant, which sets the company from the verified token for one transaction), and that
// company's ID for the playbook lookup. Neither comes from the client.
export interface SkillsOf {
  orgId: string;
  read: <T>(work: (pg: Client) => Promise<T>) => Promise<T>;
  // Step 16: the person's read limit (src/server.ts). Listing, getting or reading a skill reads the playbook from
  // Neon, so it spends one read slot per request like a read tool; on refusal it throws the answer to send back.
  takeReadSlot?: () => Promise<void>;
}

// The company's own skill: built from what its admins saved in Neon, as the text the
// client will read, so the digests describe exactly what is served. Every company has one
// (empty until an admin fills it in), so a company's list never depends on whether it has
// saved anything, and the shared skill can rely on the name.
async function playbookSkill({ orgId, read }: SkillsOf): Promise<ServedSkill> {
  let text: string;
  try {
    text = renderPlaybookSkill(await read((pg) => readPlaybook(pg, orgId)));
  } catch (error) {
    // Say so rather than list nothing: a missing playbook would read as "no targets on file".
    // The log gets only Postgres's error code, never its message, which can quote values.
    const code = (error as { code?: unknown })?.code;
    console.error(`company-playbook skill failed: Postgres error ${typeof code === "string" ? code : "unknown"}`);
    throw new Error("This company's playbook could not be read just now. Try again in a moment.");
  }
  const files = { [SKILL_FILE]: text };
  return { entry: await skillEntry(`${SKILL_ORGANISATION}/company-playbook`, files), files };
}

// The skills one caller may see. Built per request, on the request's own server.
async function skillsForCaller(of: SkillsOf): Promise<ServedSkill[]> {
  const [shared, playbook] = await Promise.all([sharedSkills(), playbookSkill(of)]);
  return [...shared, playbook];
}

// The source the extension asks. It builds the list once per request (the entries carry
// digests, so they are computed from the exact text served) and answers all three
// methods from it, which keeps listing, getting and reading consistent with each other.
export function skillSource(of: SkillsOf): SkillSource {
  let served: Promise<ServedSkill[]> | undefined;
  const skills = () => (served ??= (async () => {
    await of.takeReadSlot?.();
    return skillsForCaller(of);
  })());
  return {
    list: async () => ({ skills: (await skills()).map((skill) => skill.entry) }),
    // Listed or not, a skill is returned only if this caller may see it.
    get: async (uri) => (await skills()).find((skill) => skill.entry.uri === uri)?.entry,
    read: async (uri) => {
      for (const skill of await skills()) {
        const folder = skill.entry.uri.slice(0, -SKILL_FILE.length);
        if (!uri.startsWith(folder)) continue;
        const text = skill.files[uri.slice(folder.length)];
        if (text !== undefined) return { text, mimeType: "text/markdown" };
      }
      return undefined;
    },
  };
}

export function registerSkills(server: McpServer, of: SkillsOf) {
  new SkillsExtension({
    source: skillSource(of),
    // Per caller, so never public; ttlMs 0 means a client asks again each time.
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  }).attach(server);
}

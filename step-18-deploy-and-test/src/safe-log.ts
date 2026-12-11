// Step 16: what an error may put in a log line.
//
// An error's message can quote whatever caused it: a Postgres error quotes row values ("Key (org_id, email)=(...)"),
// a fetch error quotes a URL with its query string, a library error can quote a header. Logs are kept and read by
// more people than the database, so a log line gets only the error's kind: its class name and, if it has one, its
// code (a Postgres SQLSTATE such as 23505, or a Node-style code such as ECONNRESET). Never its message or stack.
export function errorKind(error: unknown): string {
  if (error === null || typeof error !== "object") return typeof error;
  const named = error as { name?: unknown; code?: unknown };
  const name = typeof named.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(named.name) ? named.name : "Error";
  const code = typeof named.code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(named.code) ? named.code : typeof named.code === "number" ? String(named.code) : "";
  return code ? `${name}:${code}` : name;
}

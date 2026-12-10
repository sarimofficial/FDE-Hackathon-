// Plain constants shared by test/global-setup.ts (which runs in Node.js) and the tests (which run in
// the Workers runtime). No imports: neither side can load the other's modules.

// The import that test/global-setup.ts plants for the OTHER test company ("test-other-company"), with
// one failed row whose reason is unmistakable. If any tool, query or consumer ever showed it to
// another company, the isolation tests would find these words.
export const OTHER_IMPORT_ID = "00000000-0000-4000-8000-0000000000b1";
export const OTHER_IMPORT_PERSON = "other-co-person";
export const OTHER_IMPORT_REASON = "Other Co secret import failure";
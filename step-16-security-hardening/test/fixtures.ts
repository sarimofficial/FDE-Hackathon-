// Plain constants shared by test/global-setup.ts (which runs in Node.js) and the tests (which run in
// the Workers runtime). No imports: neither side can load the other's modules.

// The import that test/global-setup.ts plants for the OTHER test company ("test-other-company"), with
// one failed row whose reason is unmistakable. If any tool, query or consumer ever showed it to
// another company, the isolation tests would find these words.
export const OTHER_IMPORT_ID = "00000000-0000-4000-8000-0000000000b1";
export const OTHER_IMPORT_PERSON = "other-co-person";
export const OTHER_IMPORT_REASON = "Other Co secret import failure";

// The sales report (step 13) that test/global-setup.ts plants for the same company: a draft waiting
// for approval, whose top product and customer are unmistakable. Same idea: if a status tool, an
// approval tool or a query ever showed it to another company, the isolation tests would find these words.
export const OTHER_REPORT_ID = "00000000-0000-4000-8000-0000000000c1";
export const OTHER_REPORT_PERSON = "other-co-person";
export const OTHER_REPORT_PRODUCT = "Other Co secret report product";
export const OTHER_REPORT_CUSTOMER = "Other Co secret report customer";

// The event (step 15) that test/global-setup.ts plants in the same company's outbox: an order.created
// whose order number and customer are unmistakable. If events/poll, list_recent_events, a webhook or a
// query ever showed it to another company, the isolation tests would find these words.
export const OTHER_EVENT_ID = "00000000-0000-4000-8000-0000000000d1";
export const OTHER_EVENT_ORDER = "OTHER-EVENT-1";
export const OTHER_EVENT_CUSTOMER = "Other Co secret event customer";

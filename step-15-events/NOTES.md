# Step 15: Events, my notes

**Live MCP URL:** https://learn-mcp-step-15.nmovie995.workers.dev/mcp

The step 14 server, copied as `learn-mcp-step-15`, now announces two events, `order.created` and `sales.threshold_reached`. Each event is written to an **outbox table in the same transaction** as the change that caused it, then handed to a **Cloudflare Queue**, so a slow client never blocks `create_order`, a failed send never loses an event, and a rolled-back order never sends one. The server offers the events through the **MCP Events extension** (`io.modelcontextprotocol/events`: `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`) by poll or by webhook. A client without Events support still works: `create_order` says in its own answer when the order took the month past the target, and the new tool `list_recent_events` lists the latest events and what to do next with each.

## What was built

| Piece | Where |
| --- | --- |
| **Outbox table** `public.events`: company, `seq` (the event's position in its own company's stream), a unique `event_id`, the name, a `dedup_key`, the payload (at most 4,000 bytes), the tenant envelope, `created_at` and `published_at`. Unique on (company, `event_id`) and on (company, name, `dedup_key`). Row-level security is forced, like every business table. The app's roles can only read and insert, and change one column (`published_at`): no DELETE, and no TRUNCATE for anyone | `db/migrations/0015_events.sql` |
| **Writing an event in the order's transaction.** `create_order`, the order form and `submit_draft` all go through one function, so all three emit events. Inside the same `forTenant` write, after the order and its lines: `order.created` (order number, date, customer **name**, number of lines, total, currency; never an email or address) and, if the month's total is now at or past the company's `monthly_sales_target` from the playbook, `sales.threshold_reached` (month, total, threshold, currency, the order that crossed it). If anything fails, the order rolls back with its events | `src/events/outbox.ts`, `src/server.ts` (`placeOrder`) |
| **Publishing after the commit.** The new event IDs go to the queue `learn-mcp-step-15-events` (one message per event: only the ID and the tenant envelope), then the rows get `published_at`. If the queue send fails, the tool still answers (the order is saved) and the event waits in the outbox. A **cron trigger every 10 minutes** runs a sweep under its own service identity (`outbox-sweep`): it sends again every event still unpublished after 2 minutes, company by company, through the tenant router | `src/events/publish.ts`, `src/index.ts` (`scheduled`) |
| **Queue consumer.** For each message: validate it; take the company only from the envelope; read the event through `forTenant` (so another company's event ID is "no such event" and nothing is sent); take the subscribers from that company's own object; **re-check each subscriber's membership in D1 right before sending**; claim the (subscription, event) pair; POST the signed webhook; record the result. Retries with a growing delay (up to 4); 410 ends the subscription; 413, a redirect or a URL that now fails the check are given up on. The event itself stays in the outbox either way | `src/events/consumer.ts` |
| **`CompanyEvents`**, one Durable Object per company, named `org:<orgId>` from the verified company (never from input). It holds the company's subscriptions and a record of which event each subscription already received. At most 10 subscriptions per person and 50 per company; a subscription lasts a week unless refreshed; an alarm clears expired ones | `src/events/company-events.ts` |
| **The Events extension methods.** `events/list` (the two events, their argument and payload schemas, delivery `poll` and `webhook`), `events/poll` (from a cursor; no cursor starts from now), `events/subscribe` (webhook mode, a `whsec_` secret, a verification challenge before a new subscription is stored), `events/unsubscribe` (only your own). The server declares the extension in its capabilities (and the top-level `events` key that ChatGPT's page asks for). **Push is not offered**: it needs a stream held open, and this Worker keeps nothing open between requests | `src/events/methods.ts`, `src/events/definitions.ts` |
| **Webhook URL check and signing.** https only, no user name or password in the URL, port 443 only, no local names (`localhost`, `*.local`, `*.internal`...), an IP written in the URL only if it is public, **every address the name resolves to must be public** (DNS over HTTPS), and **redirects are never followed** (a 3xx is a failed delivery). The check runs when a client subscribes and again before every send. Messages carry `webhook-id` (the event ID), `webhook-timestamp` and `webhook-signature` (`v1,` + base64 HMAC-SHA256 of `id.timestamp.body` with the subscriber's secret), so a receiver can check the sender and drop a copy | `src/events/webhook.ts` |
| **Tool `list_recent_events`** (read-only; inputs `name?`, `limit` 1 to 50). The fallback for clients without Events. Its text gives, for each event: the time (UTC), what happened, whether it was handed to the delivery queue, and the next step | `src/server.ts`, `src/events/definitions.ts` (`NEXT_STEP`) |
| **The event-to-action flow** (see below): `sales.threshold_reached` leads the model to the sales chart widget (`get_sales_summary`) or to a report task (`generate_sales_report`) | `src/events/definitions.ts`, `src/server.ts` (`thresholdNote`) |

## Where subscriptions and the threshold state live: the trade-off

I had two places to keep subscriptions:

**A. Per person, in each person's `UserState` Durable Object from step 11** (`org:<orgId>:user:<userId>`).
- Good: it is simple. A subscription sits beside the person's other state, and one object has one owner, so nobody else's code touches it.
- Bad: `order.created` and `sales.threshold_reached` belong to the **whole company**. To deliver one, the consumer would first need the list of people who subscribed, and that list is company-wide state that would have to live somewhere else anyway. Or it asks every member's object, which wakes objects that never subscribed. And "has this month's target already been announced?" belongs to nobody in particular, so each person's object would keep its own copy, and the copies could disagree.

**B. One `CompanyEvents` object per company, named from the company ID** (what I built).
- Good: one place to ask "who in this company wants `order.created`?". It is one read, in one object. A claim ("this subscription has been sent this event") is made in one object whose storage calls are synchronous, so two copies of the same queue message cannot both win the right to send.
- Bad: **it holds every member's subscriptions**, including each one's webhook URL and secret. One object is also one thread for the whole company. And a bug that returned "all subscriptions" would show a colleague's URL and secret to another colleague. (A different company's would not be reachable at all: the object's name comes from the verified company.)

I chose B because events are a company-wide thing. To pay its price:
- Every method that touches one subscription matches the **user ID from the verified caller**: a subscription is keyed by person, URL, event and arguments, so you can refresh or remove only your own (`events/unsubscribe` on someone else's gives "you have no such subscription").
- No tool or method lists subscriptions or returns a URL or secret to a client. Only the queue consumer reads the subscriber list (`active()`), and it uses each secret only to sign that subscriber's messages.
- The limits (10 per person, 50 per company) keep one object small. If a company ever had thousands of subscribers I would split the object by event name.

**The threshold state is in neither place.** "The threshold was already announced for this month and target" is the outbox row itself: `sales.threshold_reached` has the unique key `month:<YYYY-MM>:target:<N>`, written in the same transaction as the order that crossed it. So it cannot fire twice for a month and target, it survives restarts and a rolled-back order leaves no trace of it. Changing the target (say from 140,000 to 150,000) is a new target, so the next crossing announces again.

### Tenant isolation: the decisions (one per layer)

- **One stream per company.** `seq` counts per company, taken under a per-company advisory lock. One shared counter would let a company guess how busy the others are from the gaps.
- **A cursor belongs to a company.** It carries a short hash of the company, so a cursor given to one company is refused (`-32602`) for another.
- **The consumer trusts nothing in the message.** It carries only an event ID and an envelope. The consumer reads the event through the tenant router under row-level security, so a message that names another company's event finds nothing and sends nothing.
- **Subscribers come only from the company's own object**, so an event is delivered only inside the company that produced it.
- **Authority at run time.** Right before each send the subscriber's membership is read from D1. Someone removed from the company after subscribing gets nothing more and the subscription is deleted. The 10-minute sweep has no person behind it, so it runs under its own service identity `outbox-sweep` and only moves IDs the server itself wrote.

## The event-to-action flow (an example)

An event says what happened, and its next step says what to do about it. Each event has one (`NEXT_STEP` in `src/events/definitions.ts`). It reaches the model in three places:
- at the end of the event's description in `events/list`;
- in `list_recent_events`, once per kind of event shown;
- in `create_order`'s own answer when the order crosses the target (`thresholdNote`), so a client without Events hears about it at the moment it happens.

The two next steps:
- `order.created`: "Call list_orders (it shows the orders table) to see the order, or get_sales_summary to see where the month stands."
- `sales.threshold_reached`: "Call get_sales_summary with group_by month (it shows the sales chart) to see the month, or generate_sales_report to start a sales report task for the year."

The example flow, as it ran live (see the screenshots):
1. An order takes December past the monthly target. `create_order` writes `order.created` and `sales.threshold_reached` in the order's transaction. Its answer says the month passed the target and names the next step.
2. Later someone asks what happened. `list_recent_events` lists the events and the next step for each kind.
3. "Follow the next step." The model calls `get_sales_summary` by month and the host shows the **sales chart widget** (ChatGPT, `chatgpt-event-to-chart.png`). Or it calls `generate_sales_report` for the year, which starts the step 14 **report task** and shows its status widget (Claude, `claude-event-to-task.png`).
4. A client that subscribes by webhook would get step 1's event as a signed POST and could go to step 3 without anyone asking. No client I use does that yet (see the client matrix below).

The next step is advice to the model, not something the server does: the server never starts a task or changes data because of an event.

## Tests

- New file `test/events.test.ts`, **19 tests**:
  - **the outbox**: `create_order` writes `order.created` with the order and keeps personal data (the email) out; an order that is not saved, or a rollback after the event was written, leaves no event and sends none; a **failed queue send loses nothing** (the order is saved, the event waits, and the sweep publishes it); `sales.threshold_reached` fires when an order takes the month to the playbook target, once per month and target;
  - **delivery**: **an event is delivered only to subscribers in its own company, on the shared tier and on the dedicated tier**; **a duplicate delivery is ignored** (the same message twice, or a retry, sends once); someone removed from the company gets nothing more; a subscriber only gets what its arguments ask for (`min_total`); 410 ends a subscription and a redirect is never followed;
  - **subscribe and unsubscribe**: non-https and private, local or reserved URLs refused in every spelling; a bad secret, an unknown event, unknown arguments and push delivery refused with the extension's error codes; a failed verification challenge stores nothing (`-32027`); refresh needs no new challenge and only the owner can unsubscribe; each company's subscriptions stay in its own object;
  - **reading**: `events/list` and `server/discover` advertise the extension; `events/poll` starts from now and returns each event once, in order; **one company never sees another's events and another company's cursor is refused**; `list_recent_events` shows the newest first with the next step and the planted event of another company only to its own company;
  - **the claim**: one sender can claim an event for a subscription, and nobody can claim it again once delivered.
- Changed files: `test/data-matrix.test.ts` (the `events` table is in the matrix: a forged insert for another company is refused, and the 7 fixed queries of the events code are checked), `test/tenancy/cross-tenant.test.ts` (`list_recent_events` in the sweep, with and without a name filter), `test/server.test.ts` (29 tools; `list_recent_events` is read-only). `test/global-setup.ts` plants an event in another company, and the tests check that its order number and customer name never show up for anyone else.
- `npm run typecheck` is clean.
- **Results:**
  - Before my last change, the whole suite passed in one run: 19 files, 380 of 380 tests (about 52 minutes).
  - After the last change (the text of `list_recent_events`, see Live test), I ran the two files it touches again: `test/events.test.ts` and `test/server.test.ts`, 62 of 62.
  - The whole suite was not run again after that change.

## Deploy (11 Dec 2026)

- Own resources for step 15:
  - Neon branch `step-15` from `step-14`, set to never expire. Migration `0015` applied to `neondb` and `stockroom_enterprise`.
  - D1 `learn-mcp-step-15-auth` (migrations applied, then the accounts copied from step 14's D1: 1 user, 2 companies, the tenant row). KV for the cache.
  - Hyperdrive `learn-mcp-step-15-sales` and `learn-mcp-step-15-enterprise`, query caching off.
  - Queues `learn-mcp-step-15-order-imports`, `-order-imports-dlq` and the new `learn-mcp-step-15-events` (no dead-letter queue: the event itself stays in the outbox), the Workflow `learn-mcp-step-15-sales-report`, and the cron trigger `*/10 * * * *`.
  - A new `BETTER_AUTH_SECRET`, passed to `wrangler deploy --secrets-file` from a temporary file that was deleted straight after.
- First deploy: version `59e48e55`. After the first live test I changed the text of `list_recent_events` (see Live test), ran the events and server tests again and deployed again: **version `35d1a369`**, the one live now.
- `compatibility_date` is still `2026-12-06`, as in steps 12 to 14 (the pinned workerd does not know later dates).

## Live test (11 Dec 2026), sarim's company

The clients:
- **Claude:** claude.ai, custom connector `learn-mcp-step-15`. It replaced the step 14 connector, because the free plan holds one.
- **ChatGPT:** Plugins, custom MCP server `learn-mcp-step-15`.

In both I signed in, chose sarim's company and clicked Allow. Before the test the playbook had no monthly target, December 2026 stood at 10 orders and PKR 136,820, and there were no events.

### How to trigger each event and confirm it arrived

**`order.created`**
- **Trigger:** any new order, for example:
  ```text
  Create an order for Lahore Traders (orders@lahoretraders.example): 1 x Sella Rice 10kg, dated today. I confirm these details, please place it now.
  ```
- **Confirm:**
  - Ask `Show my company's recent events (list_recent_events)`. The order is listed as "handed to the delivery queue".
  - In a terminal in the step folder, `npx wrangler tail learn-mcp-step-15` shows the queue batch (`Queue learn-mcp-step-15-events (2 messages) - Ok`). It also shows one `event_delivery` line per event, with how many subscribers got it.
  - A webhook subscriber gets a signed POST.

**`sales.threshold_reached`**
- **Trigger:** set a target just above the month's total, then place an order that crosses it. For example:
  ```text
  Set our company's monthly sales target to PKR 140,000 in the sales playbook. I confirm this change, please save it now.
  ```
- **Confirm:**
  - `create_order`'s own answer says the order took the month past the target.
  - `list_recent_events` shows the event.
  - The same target is never announced twice in a month. A new target is a new announcement.

### What happened

1. **Claude:** target PKR 140,000 saved. Order **SO-1152** (Lahore Traders, 1 x Sella Rice 10kg, PKR 3,900). Claude's answer said the order took December to PKR 140,720, past the PKR 140,000 target. That is `create_order`'s own note, which works without Events.
2. **Claude:** `list_recent_events` showed both events. But the first version of its text had no time zone and no queue state, so Claude wrote "Published to queue: Not shown" and had to guess the time zone: claude.ai gives the model only the text of a tool result, not `structuredContent`.
   - **The change I made:** the text now carries the time in UTC, whether the event reached the delivery queue, and the next step for each kind of event.
   - I added those to the test, ran the events and server tests again (62 of 62 passed) and deployed again (version `35d1a369`).
3. **ChatGPT:** target raised to PKR 150,000, a new target, so a new crossing is announced. Order **SO-1153** (Karachi Foods, 3 x Sella Rice 10kg, PKR 11,700) took December to PKR 152,420.
4. **ChatGPT:** `list_recent_events` gave all four events, newest first, with UTC times, "Yes" for the queue, and the server's next steps word for word (`chatgpt.png`).
5. **ChatGPT, event to widget:** "Follow the server's suggested next step for the newest sales.threshold_reached event" led to `get_sales_summary` by month and the sales chart widget: PKR 4,899,920 from 141 orders (`chatgpt-event-to-chart.png`).
6. **Claude:** `list_recent_events` again, on the new version: the same four events with UTC times and "Yes" (`claude.png`). Claude also noticed that SO-1153 and the PKR 150,000 target did not come from its own chat. Events are company-wide, so it saw what was done in ChatGPT.
7. **Claude, event to task:** "Follow the server's suggested next step ... start the sales report task for 2026" led to `generate_sales_report`: report `b2ce7623-ab4b-4145-9738-a3e7440ec2c3` and its task widget, a draft (PKR 4,899,920, 141 orders, PKR 34,751 per order) waiting for an admin to approve it (`claude-event-to-task.png`).
8. **ChatGPT, subscription:** I asked ChatGPT to subscribe the chat to `order.created`. It answered that it cannot subscribe this chat to the events and can only check `list_recent_events` when asked (`chatgpt-events-support.png`).

What the server recorded (a read-only query on the `step-15` branch, and `wrangler tail`):
- sarim's company's outbox has 4 events, `seq` 1 to 4:
  - `order.created` SO-1152;
  - `sales.threshold_reached`, key `month:2026-12:target:140000` (total 140,720);
  - `order.created` SO-1153;
  - `sales.threshold_reached`, key `month:2026-12:target:150000` (total 152,420).
- Each event was handed to the queue within a few seconds of its order (`published_at`). Sarim Enterprise's stream is empty.
- The queue consumer ran for each event and logged `0 delivered`, because no client has subscribed.
- The 10-minute sweep logged `{"event":"events_sweep","identity":"outbox-sweep","companies":2,"republished":0,"failed":0}`: nothing was left behind.

### Client matrix: who supports Events today

From https://modelcontextprotocol.io/extensions/client-matrix, checked on 11 Dec 2026.

| Client | Events in the matrix | What happened |
| --- | --- | --- |
| Claude (claude.ai) | Not supported | No subscription. The rest works: `create_order`'s note, `list_recent_events`, and the next step to the report task. |
| Claude Desktop | Not supported (only MCP Apps is listed) | Not tested on its own. It uses the same connector. |
| ChatGPT (Plugins, custom MCP server) | Webhook | OpenAI's page (https://developers.openai.com/plugins/build/mcp-events) says Events work in Work chats on ChatGPT web, in the desktop app with Cloud selected, and in dots. My account is on the Go plan and has no Work chats. In a normal chat ChatGPT said it cannot subscribe. The fallback works as in Claude. |

The webhook and poll paths are tested in `test/events.test.ts`, with a fake internet standing in for the receivers. I will try a live subscription again when a client I use can subscribe.

### Screenshots

All are real captures of the browser pane, converted from JPEG to PNG, with nothing private in them.
- `claude.png`: `list_recent_events` in Claude: four events, UTC times, handed to the queue, the server's next steps.
- `claude-event-to-task.png`: following the threshold event's next step in Claude starts the report task.
- `chatgpt.png`: `list_recent_events` in ChatGPT.
- `chatgpt-event-to-chart.png`: following the threshold event's next step in ChatGPT shows the sales chart widget.
- `chatgpt-events-support.png`: ChatGPT saying it cannot subscribe to the events in a normal chat (the client-support note).

## Project defence

Video: still to record. The link goes here before the `step-15-done` tag.

## Leftovers and things I did not do

- **Webhook delivery did not run live.** No client I use subscribes yet: Claude does not support Events, and ChatGPT supports them only in Work chats, which my plan does not have. So the consumer logged `0 delivered` for each event. The webhook path is tested with a fake internet standing in for the receivers: signing, a duplicate sent once, a retry, 410, redirects and other companies.
- **`events/poll` did not run live** either, for the same reason. It is tested.
- **`webhook-id` is the event ID.** I followed ChatGPT's page, so a receiver can drop a copy by its ID. The Events extension says a server should not derive `webhook-id` from the event ID. If a client needs that, it is one value in `src/events/webhook.ts`.
- **The URL check and the send look up the name separately.** The check resolves the host with DNS over HTTPS, then `fetch` resolves it again. So a name that answers differently the second time (DNS rebinding) is not fully closed. I will look at it again in step 16 (security hardening).
- **Push delivery is not offered**, because it needs a stream held open and this Worker keeps nothing open between requests.
- **Claude Desktop was not tested on its own.**

## Reflection

1. **What I learned:** Maine seekha ke MCP Events ke through order.created aur sales.threshold_reached jaise events track kiye ja sakte hain.
2. **What was hard and how I got past it:** Mushkil events ko samajhna aur delivery queue check karna tha, jo list_recent_events aur sales summary se hal kiya.
3. **What I will learn next on my own:** Aage main khud event subscriptions, automated notifications aur event-driven workflows banana seekhunga.

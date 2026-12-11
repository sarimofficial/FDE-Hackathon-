# Stockroom Inventory: client file

The client is **Stockroom**, the startup whose sales assistant I built in steps 1 to 20. Its customers (small
distributors and retailers) are the companies that use Stockroom Inventory. This file holds the discovery notes, the
proposal, the price, the demo feedback and the acceptance tests. The technical write-up is in `NOTES.md`.

## 1. Discovery notes

**What the brief already told me:**

- Stockroom's sales assistant is selling, and its customers now want inventory and purchasing in the same AI apps.
- The users are a small distributor's staff: a store keeper who records stock, a buyer who raises purchase orders,
  and an owner or manager who approves them. Many of them write in Roman Urdu as well as English, and amounts are
  in rupees (PKR).
- They work in Claude or ChatGPT, not in a separate back-office app, so the screens must appear in the chat.
- Each customer is a separate company, and no company may ever see another's stock, suppliers or prices.
- Stockroom sells to many small companies, so each one must be able to start free, pay by itself and upgrade.

> TODO (you): notes from a 30-minute interview with a real small business (or a classmate playing one). Write what
> they said, not what you expected. Questions to cover:
>
> 1. How do you track stock today (paper register, Excel, WhatsApp, an ERP)? Who updates it, and how often?
> 2. How do you find out something is running low? What happened the last time something ran out?
> 3. Walk me through your last purchase order: who decided, who approved, how it reached the supplier.
> 4. Above what amount must the owner approve an order?
> 5. How do you check that a delivery matches the order?
> 6. Which AI app do your staff already use, and on which device?
> 7. What would you pay each month for this, and what would make it worth it?

## 2. Proposal (one page)

**Problem.** A small distributor finds out an item is out of stock when a customer asks for it. Orders to suppliers
are raised from memory, approvals happen over the phone, and nobody can say quickly what the stock is worth.

**What I will deliver.** Stockroom Inventory, an MCP app that the customer's staff use inside Claude and ChatGPT:

- Stock levels with low and out-of-stock flags, stock movements (sales, returns, damage) and shelf counts.
- Suppliers and products, with reorder points and reorder quantities.
- A reorder form that suggests what to order, grouped by supplier.
- Purchase orders: created by staff, approved by a manager above a threshold the company sets (the manager types
  APPROVE to confirm), then received into stock.
- A dashboard: stock value, low items, open orders and orders waiting for approval.
- Companies, staff and managers, with each company's data kept apart.
- Plans per company (Free, Pro and Team) with self-serve upgrade through Stripe.
- A directory submission pack for Claude's and ChatGPT's directories (Stockroom decides when to submit).
- Handover: architecture, setup steps, a release checklist with rollback, tests and an eval set.

**Out of scope for this version.** Emailing purchase orders to suppliers, partial deliveries, CSV import of price
lists or stock counts, barcode scanning, accounting or tax integration, company single sign-on, a dedicated
database per customer, and searching supplier documents by meaning. Each can be quoted separately later.

**Assumptions.** Stockroom owns the Cloudflare, Neon and Stripe accounts and any domain. Stripe stays in test mode
until Stockroom switches it on with its own live account. Privacy policy and terms are drafts for Stockroom's lawyer.

**Timeline.** Built and running on staging and production now. The handover finishes after the acceptance tests in
section 5 pass.

## 3. Price

> Draft for me to confirm before sending.

| Item | Price (USD) | What it covers |
| --- | --- | --- |
| Build (one-time, fixed) | **$3,000** | everything in the proposal above, deployed to staging and production, plus the handover documents |
| Run and support (monthly) | **$150 a month** | hosting costs up to $30 a month, watching logs and errors, one release a month through the staging checks, security updates, and up to 2 hours of small changes |
| Extra work | $50 an hour, quoted in advance | anything out of scope |

**The costs behind it.** Running the service costs about $15 to $20 a month at launch: Cloudflare Workers Paid at
$5 (Workers, KV, Hyperdrive and Durable Objects inside its included usage at this size) and Neon on pay-as-you-go
at about $10 to $15 (one production branch that scales to zero when idle, and a mostly idle staging branch). Stripe
takes its fee from each payment. The details are in `NOTES.md`, "Price".

**Why this price works for Stockroom.** Eight customers on Pro ($19 a month) pay the monthly fee, and every customer
after that is profit for Stockroom. The build fee is fixed, so Stockroom knows the cost up front.

## 4. Demo feedback

> TODO (you): run the demo (`NOTES.md`, "Demo script") live with the client, then write down here:
> the date, who attended, what they liked, what confused them, what they asked for, and what you agreed to change.

| Feedback | What I will do | Status |
| --- | --- | --- |
| TODO (you) | TODO (you) | TODO (you) |

## 5. Acceptance tests

Five tests for the client to run themselves, in Claude or ChatGPT, on a demo company. These are my drafts: rewrite
each "test" line in the client's own words after the interview, then mark each one passed or failed after they try it.

| # | Test (in the client's words) | Expected | Result |
| --- | --- | --- | --- |
| 1 | "Show me what is running low, so I know what to order." | The stock table appears with only low and out-of-stock items, each with its reorder point | TODO (you) |
| 2 | "Make an order for everything that is low, grouped by supplier." | The reorder form opens with suggested quantities per supplier; creating the order shows a purchase-order card | TODO (you) |
| 3 | "A big order must wait for my approval, and my staff cannot approve it." | An order above the threshold is *submitted*; staff are refused; a manager approves only after typing APPROVE | TODO (you) |
| 4 | "When the goods arrive, the stock should go up by itself." | Receiving the approved order marks it *received* and adds every line to stock | TODO (you) |
| 5 | "Another company using this must never see our stock or prices." | A second company sees only its own data; asking for the first company's order or product finds nothing | TODO (you) |

> TODO (you): after the client tries them, record the date, the client app used, and any failure with what you
> fixed. All five must pass before the handover is signed off.

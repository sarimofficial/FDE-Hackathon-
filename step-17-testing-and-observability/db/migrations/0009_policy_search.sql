-- 0009: search by meaning with pgvector (step 08, prompt 3).
--
-- Each company's sales policies are split into passages, one per numbered rule, and
-- each passage is stored with its document, its line number and its embedding: the
-- 1,024 numbers bge-m3 makes from the text, so a search can find a rule by meaning
-- and cite exactly where it came from (book lessons 19.13 to 19.15).
--
-- The company sits on the SAME row as the vector. A search then filters by company
-- and ranks by distance in one place; with the company in a separate table an
-- approximate index can fill its few candidates with other companies' rows (19.13).
--
-- Both tables are business data, so they get exactly the step 06 treatment: forced
-- row-level security on org_id, written only through forTenant, no TRUNCATE.
-- scripts/migrate-all.mjs applies this file to every tenant database (the shared
-- neondb and each dedicated database), each with its own extension.

-- pgvector is installed per database, not per project (Neon docs).
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document a company has, e.g. ('discounts', 'Discount policy').
CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL,
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  title       text        NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. `line` is the rule's number in its document, so an answer can
-- cite "Discount policy, line 3". embedding_model records which model made the
-- numbers: a search must never compare vectors from two different models.
CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line BETWEEN 1 AND 100),
  content         text         NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 1000),
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products can be found by what they are for, not only by name. The description is
-- one plain sentence; its embedding is filled by `npm run embed` (NULL until then,
-- and a NULL embedding is simply never returned by a search).
ALTER TABLE public.products
  ADD COLUMN description           text CHECK (description IS NULL OR length(description) <= 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text;

-- One sentence per sample product, for every company that has it (the demo company
-- and every company seeded from it). The migration runs as the database owner, which
-- on Neon has BYPASSRLS, so this one UPDATE reaches every company's rows.
UPDATE public.products SET description = CASE name
  WHEN 'Basmati Rice 5kg'       THEN 'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday family meals.'
  WHEN 'Sella Rice 10kg'        THEN 'Parboiled sella rice in a 10 kg sack; the grains stay separate, suited to restaurants and catering.'
  WHEN 'Atta Flour 10kg'        THEN 'Whole-wheat chakki atta in a 10 kg bag for rotis, chapatis and parathas.'
  WHEN 'Cooking Oil 5L'         THEN 'Refined vegetable cooking oil in a 5 litre tin for frying and everyday cooking.'
  WHEN 'Desi Ghee 1kg'          THEN 'Pure clarified butter (desi ghee) in a 1 kg tin for sweets, halwa and rich curries.'
  WHEN 'Red Chilli Powder 500g' THEN 'Ground red chilli powder, 500 g, adds heat and colour to curries and marinades.'
  WHEN 'Turmeric 500g'          THEN 'Ground turmeric (haldi) powder, 500 g, for colour and flavour in curries and daal.'
  WHEN 'Black Tea 900g'         THEN 'Strong loose black tea leaves, 900 g, for doodh patti and everyday chai.'
  WHEN 'Sugar 5kg'              THEN 'Refined white sugar in a 5 kg bag for tea, baking and desserts.'
  WHEN 'Dates 1kg'              THEN 'Soft dried dates, 1 kg box, a sweet snack and the traditional food for breaking a fast in Ramadan.'
  ELSE description
END;

-- Forced row-level security, exactly like 0007: a company sees and writes only rows
-- whose org_id equals the company set for the transaction; with none set, nothing.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.policy_documents FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.policy_passages FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads passages for searches. add_policy_document (admin only, checked
-- in the tool) replaces a document: it deletes that document's passages and inserts
-- new ones, so the writer group gets DELETE here, on these two tables only.
-- products: the writer may set only the embedding columns, never names or prices.
GRANT SELECT ON public.policy_documents, public.policy_passages TO stockroom_reader;
GRANT INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO stockroom_writer;
GRANT UPDATE (description_embedding, description_model) ON public.products TO stockroom_writer;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages
  FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;

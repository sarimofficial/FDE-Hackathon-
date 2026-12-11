-- 0011: each company's own sales playbook (step 10, prompt 5).
--
-- One row per company, keyed by org_id, under the same forced row-level security as
-- every other business table. The server turns this row into the company's own skill,
-- company-playbook (src/playbook.ts), listed and served only to that company.
--
-- What is stored here is PLAIN DATA that company admins typed. The skill renders it as
-- quoted data under a heading that says so, never as instructions to the model, and the
-- limits below keep it short. The tool (update_company_playbook) enforces the same limits
-- first; these CHECKs are the second wall, for anything that reaches the table another way.
--
-- - monthly_sales_target: the company's revenue target for one month, in its currency
--   (company_settings.currency). NULL while none is set.
-- - product_terms: the terms that apply to its products, one short paragraph. No line
--   breaks, control characters or backticks (a backtick could close the code block the
--   text is quoted in).
-- - sign_off_steps: who must approve what, one step per line (at most 6 lines of 160
--   characters). The same character rules.
-- - updated_by: the Better Auth user ID of the admin who last changed it (for audit).
CREATE TABLE public.company_playbook (
  org_id               text PRIMARY KEY,
  monthly_sales_target numeric(14, 2) CHECK (monthly_sales_target > 0),
  product_terms        text NOT NULL DEFAULT ''
                         CHECK (char_length(product_terms) <= 600 AND product_terms !~ '[[:cntrl:]`]'),
  sign_off_steps       text NOT NULL DEFAULT ''
                         CHECK (
                           char_length(sign_off_steps) <= 1000
                           AND replace(sign_off_steps, E'\n', '') !~ '[[:cntrl:]`]'
                           AND coalesce(array_length(string_to_array(sign_off_steps, E'\n'), 1), 0) <= 6
                         ),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text NOT NULL
);

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.company_playbook FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Every signed-in member of the company reads its playbook (it feeds the skill); the
-- admin-only tool inserts or updates its own company's row (the role check is in the
-- tool; the policy keeps it to one company). No DELETE, and no TRUNCATE for anyone.
GRANT SELECT ON public.company_playbook TO stockroom_reader;
GRANT INSERT, UPDATE ON public.company_playbook TO stockroom_writer;
REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;

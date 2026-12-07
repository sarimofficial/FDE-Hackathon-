-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value, there are no repeating groups, and each row
-- can be identified by a key.
--
-- What breaks it in staging.flat_sales: product_name, category, quantity and
-- unit_price. Four rows (SO-1017, SO-1058, SO-1101, SO-1133) hold lists such as
-- "Sugar 5kg; Turmeric 500g" with "6; 9". You cannot sum a quantity of "6; 9", or
-- ask "who bought Turmeric?" without string tricks. That is also why quantity and
-- unit_price had to be text.
--
-- The fix: split every list into one row per product, store numbers as numbers,
-- and give the table a real key. An order never lists the same product twice, so
-- one line is identified by (company, order, product).
CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  quantity       integer       NOT NULL CHECK (quantity > 0),
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name)
);

-- unnest() walks the four lists side by side: the 1st product goes with the 1st
-- quantity and the 1st price. A row whose lists have different lengths would leave
-- a NULL, which NOT NULL refuses, so the whole migration would roll back instead of
-- loading a wrong pairing. Single-value rows become lists of one.
INSERT INTO staging.sales_1nf
  (org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, quantity, unit_price)
SELECT f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(item.product_name), trim(item.category),
       trim(item.quantity)::integer, trim(item.unit_price)::numeric(10,2)
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.quantity, ';'),
  string_to_array(f.unit_price, ';')
) AS item (product_name, category, quantity, unit_price);

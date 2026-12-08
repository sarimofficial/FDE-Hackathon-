-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: when the key has several columns, every other column must depend on
-- the WHOLE key, not on part of it.
--
-- What breaks it in staging.sales_1nf, whose key is (org_id, order_no, product_name):
-- - order_date, customer_name, customer_email, customer_city depend on order_no
--   alone. An order with 3 lines repeats them 3 times.
-- - category depends on product_name alone. Black Tea is repeated on 31 lines, and
--   7 of them say "Drinks" instead of "Beverages".
-- - Only quantity and unit_price depend on the whole key (this order AND this product).
--
-- The fix: one table per thing the facts describe. Order facts go to orders_2nf
-- (key: order), product facts to products_2nf (key: product), and what belongs to
-- the pair stays in order_lines_2nf.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

-- DISTINCT keeps one row per order. If two lines of one order disagreed (say, two
-- dates), there would be two rows for one key and the PRIMARY KEY would stop the
-- migration: the database refuses to guess.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

-- Black Tea has two categories, and a product can only have one. This is a data
-- cleaning decision, written down here: keep the category used on the most lines
-- ("Beverages", 24 lines against 7).
INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category
FROM staging.sales_1nf
GROUP BY org_id, product_name, category
ORDER BY org_id, product_name, count(*) DESC, category;

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no)     REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, product_name, quantity, unit_price
FROM staging.sales_1nf;

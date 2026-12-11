-- 0004: THIRD NORMAL FORM (3NF): the design the server uses.
--
-- The rule: no column depends on another column that is not the key. Each fact is
-- stored once, in the table about the thing it describes.
--
-- What breaks it in the 2NF tables:
-- - staging.orders_2nf: order_no -> customer_email -> customer_name, customer_city.
--   The city is a fact about the CUSTOMER, reached through the order. So every order
--   repeats it, and that is how Karachi Foods got two cities: the move to Hyderabad
--   was typed on some orders and not others.
-- - staging.products_2nf: the category is a name typed per product. Stored as its
--   own table, "Beverages" exists once and a product points to it, so "Drinks"
--   cannot creep in.
--
-- The fix: customers and categories get their own tables; orders point to a
-- customer and products point to a category, by foreign key.
--
-- A COPY ON PURPOSE: order_items.unit_price looks like a 3NF break, because
-- products.list_price already holds a price. It is kept deliberately: it is the
-- price AT THE TIME OF SALE. Basmati Rice went from 2450 to 2600 in July; if lines
-- read today's catalog price, every past invoice and last year's revenue would change.
--
-- The company is in every key (book lesson 19.7). Every primary key starts with
-- org_id and every foreign key includes it, so a row can only ever point at a row
-- of the SAME company: an order of company A cannot reference a customer of company B.

CREATE TABLE public.categories (
  org_id      text    NOT NULL,
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.customers (
  org_id      text    NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  email       text    NOT NULL CHECK (email LIKE '_%@_%._%'),
  city        text    NOT NULL CHECK (btrim(city) <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  name        text          NOT NULL CHECK (btrim(name) <> ''),
  category_id integer       NOT NULL,
  list_price  numeric(10,2) NOT NULL CHECK (list_price > 0),  -- today's catalog price
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id      text    NOT NULL,
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_no    text    NOT NULL CHECK (btrim(order_no) <> ''),
  order_date  date    NOT NULL,
  customer_id integer NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     text          NOT NULL,
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),  -- the copy on purpose
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)   REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Indexes for the questions the tools ask most: by date, by customer, by product.
CREATE INDEX orders_by_date          ON public.orders (org_id, order_date);
CREATE INDEX orders_by_customer      ON public.orders (org_id, customer_id);
CREATE INDEX order_items_by_product  ON public.order_items (org_id, product_id);

-- Move the data, matching rows by their natural keys (names, emails, order numbers).

INSERT INTO public.categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf;

-- One row per customer. Karachi Foods appears with two cities; the customer's
-- current city is the one on their LATEST order (Hyderabad, after the August move).
INSERT INTO public.customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email) org_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_no DESC;

-- Today's catalog price is the price on the product's most recent sale.
INSERT INTO public.products (org_id, name, category_id, list_price)
SELECT p.org_id, p.product_name, c.category_id, latest.unit_price
FROM staging.products_2nf p
JOIN public.categories c ON c.org_id = p.org_id AND c.name = p.category
JOIN LATERAL (
  SELECT l.unit_price
  FROM staging.order_lines_2nf l
  JOIN staging.orders_2nf o ON o.org_id = l.org_id AND o.order_no = l.order_no
  WHERE l.org_id = p.org_id AND l.product_name = p.product_name
  ORDER BY o.order_date DESC, o.order_no DESC
  LIMIT 1
) AS latest ON true;

INSERT INTO public.orders (org_id, order_no, order_date, customer_id)
SELECT o.org_id, o.order_no, o.order_date, c.customer_id
FROM staging.orders_2nf o
JOIN public.customers c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN public.orders   o ON o.org_id = l.org_id AND o.order_no = l.order_no
JOIN public.products p ON p.org_id = l.org_id AND p.name = l.product_name;

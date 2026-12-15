-- The other runtime framework's own migration: the platform's classifier never reads it.
CREATE TABLE products (sku text PRIMARY KEY, name text NOT NULL, price integer NOT NULL);
ALTER TABLE products OWNER TO catalog_owner;

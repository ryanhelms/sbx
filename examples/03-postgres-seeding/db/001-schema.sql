-- The schema the seed job fills. A real app would run its migrations instead.
CREATE TABLE accounts (username text PRIMARY KEY, email text NOT NULL, verifier text NOT NULL);
CREATE TABLE customers (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, joined date NOT NULL);
CREATE TABLE orders (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer integer NOT NULL REFERENCES customers (id),
  total numeric(8, 2) NOT NULL CHECK (total > 0),
  placed timestamptz NOT NULL
);
CREATE TABLE audit_log (entry integer);
CREATE FUNCTION note_order() RETURNS trigger LANGUAGE plpgsql AS $body$
  BEGIN INSERT INTO audit_log VALUES (NEW.id); RETURN NEW; END $body$;
CREATE TRIGGER noted AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION note_order();

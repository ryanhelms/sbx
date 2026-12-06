-- The schema the seed job fills. A real app would run its migrations instead.
CREATE TABLE warehouses (id INT AUTO_INCREMENT PRIMARY KEY, city VARCHAR(40) NOT NULL, open TINYINT NOT NULL);
CREATE TABLE shipments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  warehouse INT NOT NULL,
  weight DECIMAL(8, 2) NOT NULL,
  sent DATETIME NOT NULL,
  FOREIGN KEY (warehouse) REFERENCES warehouses (id)
);
CREATE TABLE schema_notes (note VARCHAR(80) NOT NULL);
INSERT INTO schema_notes VALUES ('created by db/001-schema.sql');

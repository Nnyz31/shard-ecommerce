DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS customers;
DROP TABLE IF EXISTS products;

-- DI-SHARD (kunci shard: customer_id)
CREATE TABLE customers (
    customer_id INT PRIMARY KEY,
    name        TEXT NOT NULL,
    email       TEXT NOT NULL,
    city        TEXT NOT NULL,
    balance     NUMERIC(14,2) NOT NULL DEFAULT 1000000 CHECK (balance >= 0),
    created_at  TIMESTAMP NOT NULL DEFAULT now()
);

-- DI-SHARD, co-located dengan customers (kunci shard: customer_id)
CREATE TABLE orders (
    order_id    BIGINT PRIMARY KEY,
    customer_id INT NOT NULL,
    total       NUMERIC(14,2) NOT NULL,
    status      TEXT NOT NULL DEFAULT 'PAID',
    created_at  TIMESTAMP NOT NULL DEFAULT now()
);
CREATE INDEX idx_orders_customer ON orders(customer_id);

-- DI-SHARD, ikut orders (satu shard dengan pemilik pesanan)
CREATE TABLE order_items (
    item_id    BIGSERIAL PRIMARY KEY,
    order_id   BIGINT NOT NULL,
    product_id INT NOT NULL,
    qty        INT NOT NULL,
    price      NUMERIC(14,2) NOT NULL
);
CREATE INDEX idx_items_order ON order_items(order_id);

-- DIREPLIKASI PENUH (salinan identik di semua shard)
CREATE TABLE products (
    product_id INT PRIMARY KEY,
    name       TEXT NOT NULL,
    category   TEXT NOT NULL,
    price      NUMERIC(14,2) NOT NULL
);
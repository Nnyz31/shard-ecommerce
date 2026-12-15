// Mengisi data dummy ke shard sesuai SHARD_COUNT
const { Pool } = require('pg');

const N = parseInt(process.env.SHARD_COUNT || '3');
const PORTS = [5433, 5434, 5435];
const TOTAL_CUSTOMERS = 1000;
const TOTAL_PRODUCTS = 100;
const ORDERS_PER_CUSTOMER = 3;

const pools = PORTS.map(port => new Pool({
  host: 'localhost', port, user: 'admin', password: 'admin123', database: 'shop',
}));

const cities = ['Jakarta', 'Bandung', 'Surabaya', 'Medan', 'Makassar', 'Yogyakarta', 'Semarang', 'Denpasar'];
const categories = ['Elektronik', 'Fashion', 'Buku', 'Olahraga', 'Rumah Tangga'];
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;

async function main() {
  console.log(`Seeding dengan SHARD_COUNT = ${N}`);

  // 1. Kosongkan semua shard (supaya aman saat ganti jumlah shard)
  for (const p of pools) {
    await p.query('TRUNCATE order_items, orders, customers, products RESTART IDENTITY');
  }

  // 2. Siapkan data di memori
  const products = [];
  for (let i = 1; i <= TOTAL_PRODUCTS; i++) {
    products.push({
      id: i, name: `Produk ${i}`,
      category: categories[i % categories.length],
      price: rand(10, 500) * 1000,
    });
  }

  // data per shard: aturan routing shard_id = customer_id % N
  const data = Array.from({ length: N }, () => ({
    cust: [], orders: [], items: [],
  }));

  let orderId = 1;
  for (let c = 1; c <= TOTAL_CUSTOMERS; c++) {
    const s = data[c % N];
    s.cust.push({
      id: c, name: `Customer ${c}`, email: `customer${c}@mail.com`,
      city: cities[c % cities.length],
    });
    for (let k = 0; k < ORDERS_PER_CUSTOMER; k++) {
      let total = 0;
      const nItems = rand(1, 3);
      for (let j = 0; j < nItems; j++) {
        const prod = products[rand(0, products.length - 1)];
        const qty = rand(1, 3);
        total += prod.price * qty;
        s.items.push({ order_id: orderId, product_id: prod.id, qty, price: prod.price });
      }
      s.orders.push({ id: orderId, customer_id: c, total });
      orderId++;
    }
  }

  // 3. Masukkan ke database
  for (let i = 0; i < N; i++) {
    const p = pools[i];
    const d = data[i];

    // products: direplikasi ke SEMUA shard yang dipakai
    await p.query(
      `INSERT INTO products(product_id,name,category,price)
       SELECT * FROM unnest($1::int[],$2::text[],$3::text[],$4::numeric[])`,
      [products.map(x => x.id), products.map(x => x.name),
       products.map(x => x.category), products.map(x => x.price)]
    );

    await p.query(
      `INSERT INTO customers(customer_id,name,email,city)
       SELECT * FROM unnest($1::int[],$2::text[],$3::text[],$4::text[])`,
      [d.cust.map(x => x.id), d.cust.map(x => x.name),
       d.cust.map(x => x.email), d.cust.map(x => x.city)]
    );

    await p.query(
      `INSERT INTO orders(order_id,customer_id,total)
       SELECT * FROM unnest($1::bigint[],$2::int[],$3::numeric[])`,
      [d.orders.map(x => x.id), d.orders.map(x => x.customer_id), d.orders.map(x => x.total)]
    );

    await p.query(
      `INSERT INTO order_items(order_id,product_id,qty,price)
       SELECT * FROM unnest($1::bigint[],$2::int[],$3::int[],$4::numeric[])`,
      [d.items.map(x => x.order_id), d.items.map(x => x.product_id),
       d.items.map(x => x.qty), d.items.map(x => x.price)]
    );

    console.log(`Shard ${i}: ${d.cust.length} customers, ${d.orders.length} orders, ${d.items.length} items, ${products.length} products`);
  }

  for (const p of pools) await p.end();
  console.log('Selesai.');
}

main().catch(e => { console.error(e); process.exit(1); });
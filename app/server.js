const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const N = parseInt(process.env.SHARD_COUNT || '3');
const PORTS = [5433, 5434, 5435];

// Satu connection pool per shard (hanya sebanyak N yang dipakai)
const pools = PORTS.slice(0, N).map(port => new Pool({
  host: 'localhost', port, user: 'admin', password: 'admin123',
  database: 'shop', max: 20,
  connectionTimeoutMillis: 2000,
}));

// Tangani error koneksi supaya server TIDAK crash saat shard mati
pools.forEach((p, i) => p.on('error', (e) => {
  console.error(`[pool ${i}] koneksi error: ${e.message || 'koneksi terputus'}`);
}));

// Jaring pengaman terakhir
process.on('uncaughtException', (e) => console.error('uncaughtException:', e.message || e));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', (e && e.message) || e));

const errMsg = (e) => (e && e.message) ? e.message : 'koneksi ke shard gagal / timeout';

// ROUTING: tentukan shard dari customer_id
const shardOf = (customerId) => customerId % N;

const app = express();
app.use(express.json());

// BARIS BARU: sajikan halaman web dari folder "public" (alamat /)
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => res.json({ ok: true, shardCount: N }));

// ============================================================
// 1) QUERY SATU SHARD: hanya shard yang relevan yang di-query
// ============================================================
app.get('/customers/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: 'id harus angka' });
  const s = shardOf(id);
  try {
    const r = await pools[s].query(
      'SELECT customer_id, name, email, city, balance FROM customers WHERE customer_id = $1', [id]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'customer tidak ditemukan', shard: s });
    res.json({ shard: s, data: r.rows[0] });
  } catch (e) {
    res.status(503).json({ error: `shard ${s} tidak tersedia`, detail: errMsg(e) });
  }
});

// ============================================================
// 2) SCATTER-GATHER: kirim ke SEMUA shard, gabungkan hasilnya
// ============================================================
app.get('/customers', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '100') || 100, 1000);
  const results = await Promise.allSettled(
    pools.map(p => p.query(
      'SELECT customer_id, name, email, city FROM customers ORDER BY customer_id LIMIT $1', [limit]))
  );
  let rows = [];
  const failedShards = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') rows = rows.concat(r.value.rows);
    else failedShards.push(i);
  });
  rows.sort((a, b) => a.customer_id - b.customer_id);
  rows = rows.slice(0, limit);
  res.json({
    count: rows.length,
    partial: failedShards.length > 0,
    failedShards,
    data: rows,
  });
});

// ============================================================
// 3) TABEL REPLIKA: products dibaca dari SATU shard saja
// ============================================================
app.get('/products', async (req, res) => {
  // coba shard 0 dulu; kalau mati, pindah ke shard berikutnya (failover baca)
  for (let i = 0; i < N; i++) {
    try {
      const r = await pools[i].query(
        'SELECT product_id, name, category, price FROM products ORDER BY product_id');
      return res.json({ servedBy: i, count: r.rows.length, data: r.rows });
    } catch (e) { /* coba shard berikutnya */ }
  }
  res.status(503).json({ error: 'semua shard tidak tersedia' });
});

// ============================================================
// 4) AGREGASI LINTAS SHARD: hitung per shard, lalu jumlahkan
// ============================================================
app.get('/stats/orders', async (req, res) => {
  const results = await Promise.allSettled(
    pools.map(p => p.query(
      `SELECT COUNT(*)::int AS order_count,
              COALESCE(SUM(total),0)::float AS revenue
       FROM orders`))
  );
  const perShard = [];
  const failedShards = [];
  let totalOrders = 0, totalRevenue = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      const row = r.value.rows[0];
      perShard.push({ shard: i, orders: row.order_count, revenue: row.revenue });
      totalOrders += row.order_count;
      totalRevenue += row.revenue;
    } else failedShards.push(i);
  });
  res.json({
    partial: failedShards.length > 0,
    failedShards,
    totalOrders,
    totalRevenue,
    avgOrderValue: totalOrders ? Math.round(totalRevenue / totalOrders) : 0,
    perShard,
  });
});

// ============================================================
// 5) AGREGASI LINTAS SHARD #2: pelanggan per kota (GROUP BY)
// ============================================================
app.get('/stats/cities', async (req, res) => {
  const results = await Promise.allSettled(
    pools.map(p => p.query(`SELECT city, COUNT(*)::int AS n FROM customers GROUP BY city`))
  );
  const merged = {};
  const failedShards = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      r.value.rows.forEach(row => { merged[row.city] = (merged[row.city] || 0) + row.n; });
    } else failedShards.push(i);
  });
  const data = Object.entries(merged)
    .map(([city, customers]) => ({ city, customers }))
    .sort((a, b) => b.customers - a.customers);
  res.json({ partial: failedShards.length > 0, failedShards, data });
});

// ============================================================
// 6) TRANSAKSI LINTAS SHARD: 2PC (Two-Phase Commit)
// failAt (opsional, untuk pengujian):
//   "prepare" = simulasi gagal saat fase 1
//   "crash"   = simulasi koordinator mati sebelum fase 2
// ============================================================
app.post('/transfer', async (req, res) => {
  const { from, to, amount, failAt } = req.body || {};
  if (!Number.isInteger(from) || !Number.isInteger(to) || !(amount > 0) || from === to)
    return res.status(400).json({ error: 'from, to (integer berbeda) dan amount (>0) wajib' });

  const sFrom = shardOf(from), sTo = shardOf(to);
  const txId = `tx_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  // ----- Satu shard saja: transaksi lokal biasa, tanpa 2PC -----
  if (sFrom === sTo) {
    let c;
    try {
      c = await pools[sFrom].connect();
      await c.query('BEGIN');
      const d = await c.query(
        'UPDATE customers SET balance = balance - $1 WHERE customer_id = $2 AND balance >= $1', [amount, from]);
      if (d.rowCount === 0) throw new Error('saldo tidak cukup atau pengirim tidak ada');
      const k = await c.query(
        'UPDATE customers SET balance = balance + $1 WHERE customer_id = $2', [amount, to]);
      if (k.rowCount === 0) throw new Error('penerima tidak ada');
      await c.query('COMMIT');
      c.release();
      return res.json({ status: 'COMMITTED', mode: 'local', shard: sFrom, txId });
    } catch (e) {
      if (c) {
        await c.query('ROLLBACK').catch(() => {});
        c.release(true); // true = buang koneksi (aman jika koneksi rusak)
      }
      return res.status(409).json({ status: 'ABORTED', mode: 'local', reason: errMsg(e), txId });
    }
  }

  // ----- Lintas shard: 2PC -----
  const parts = [
    { shard: sFrom, sql: 'UPDATE customers SET balance = balance - $1 WHERE customer_id = $2 AND balance >= $1', args: [amount, from], name: 'pengirim' },
    { shard: sTo,   sql: 'UPDATE customers SET balance = balance + $1 WHERE customer_id = $2',                   args: [amount, to],   name: 'penerima' },
  ];
  const gid = (p) => `${txId}_s${p.shard}`;
  const clients = [];
  const prepared = [];
  let decided = false; // true setelah keputusan COMMIT dicatat (titik tidak bisa kembali)

  try {
    // ---------- FASE 1: PREPARE ----------
    for (const p of parts) {
      const c = await pools[p.shard].connect();   // gagal di sini jika shard mati
      clients.push({ p, c });
      await c.query('BEGIN');
      const r = await c.query(p.sql, p.args);
      if (r.rowCount === 0) throw new Error(`${p.name} gagal (saldo tidak cukup / tidak ada)`);
      if (failAt === 'prepare' && p === parts[1]) throw new Error('simulasi gagal saat PREPARE');
      await c.query(`PREPARE TRANSACTION '${gid(p)}'`);
      prepared.push(p);
    }

    // Catat keputusan COMMIT di tx_log (shard 0)
    await pools[0].query("INSERT INTO tx_log(tx_id, decision) VALUES ($1,'COMMIT')", [txId]);
    decided = true;

    if (failAt === 'crash') {
      clients.forEach(x => x.c.release());
      return res.status(500).json({
        status: 'COORDINATOR_CRASH_SIMULATED', txId,
        note: 'transaksi menggantung di pg_prepared_xacts, panggil POST /recover',
      });
    }

    // ---------- FASE 2: COMMIT ----------
    for (const p of parts) {
      const c = clients.find(x => x.p === p).c;
      await c.query(`COMMIT PREPARED '${gid(p)}'`);
    }
    clients.forEach(x => x.c.release());
    return res.json({ status: 'COMMITTED', mode: '2PC', fromShard: sFrom, toShard: sTo, txId });

  } catch (e) {
    // Jika keputusan COMMIT sudah dicatat tapi fase 2 gagal: JANGAN rollback.
    // Biarkan /recover yang menyelesaikan commit.
    if (decided) {
      clients.forEach(x => x.c.release(true));
      return res.status(202).json({
        status: 'COMMIT_PENDING', mode: '2PC', reason: errMsg(e), txId,
        note: 'keputusan COMMIT sudah dicatat, panggil POST /recover',
      });
    }

    // ---------- ROLLBACK ----------
    for (const { p, c } of clients) {
      try {
        if (prepared.includes(p)) await c.query(`ROLLBACK PREPARED '${gid(p)}'`);
        else await c.query('ROLLBACK');
      } catch (_) {}
      c.release(true);
    }
    await pools[0].query(
      "INSERT INTO tx_log(tx_id, decision) VALUES ($1,'ABORT') ON CONFLICT DO NOTHING", [txId]
    ).catch(() => {});
    return res.status(409).json({ status: 'ABORTED', mode: '2PC', reason: errMsg(e), txId });
  }
});

// ============================================================
// RECOVERY: selesaikan transaksi yang menggantung
// ============================================================
app.post('/recover', async (req, res) => {
  const report = [];
  for (let i = 0; i < pools.length; i++) {
    let rows;
    try { rows = (await pools[i].query('SELECT gid FROM pg_prepared_xacts')).rows; }
    catch (e) { report.push({ shard: i, error: 'shard tidak tersedia' }); continue; }

    for (const { gid } of rows) {
      const txId = gid.replace(/_s\d+$/, '');
      let decision;
      try {
        const d = await pools[0].query('SELECT decision FROM tx_log WHERE tx_id = $1', [txId]);
        decision = (d.rows.length && d.rows[0].decision === 'COMMIT') ? 'COMMIT' : 'ABORT';
      } catch (_) {
        // tx_log (shard 0) tidak terbaca: JANGAN menebak, tunda dulu
        report.push({ shard: i, gid, action: 'DITUNDA (tx_log tidak tersedia)' });
        continue;
      }
      const sql = decision === 'COMMIT' ? `COMMIT PREPARED '${gid}'` : `ROLLBACK PREPARED '${gid}'`;
      try {
        await pools[i].query(sql);
        report.push({ shard: i, gid, action: decision });
      } catch (e) {
        report.push({ shard: i, gid, error: errMsg(e) });
      }
    }
  }
  res.json({ recovered: report });
});

// ============================================================
// Lihat saldo dua customer sekaligus (untuk pengujian)
// ============================================================
app.get('/balance/:a/:b', async (req, res) => {
  const out = {};
  for (const id of [parseInt(req.params.a), parseInt(req.params.b)]) {
    try {
      const r = await pools[shardOf(id)].query('SELECT balance FROM customers WHERE customer_id=$1', [id]);
      out[id] = r.rows[0] ? r.rows[0].balance : null;
    } catch (e) {
      out[id] = `shard ${shardOf(id)} tidak tersedia`;
    }
  }
  res.json(out);
});

app.listen(3000, () => console.log(`Server jalan di http://localhost:3000 (SHARD_COUNT=${N})`));
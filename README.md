# Toko Terdistribusi: E-Commerce dengan Sharding PostgreSQL

Aplikasi web e-commerce berbasis database terdistribusi. Data tersebar pada 3 shard PostgreSQL
(Docker Compose), routing shard dilakukan di level aplikasi (Node.js + Express), dan transaksi
lintas shard memakai Two-Phase Commit (2PC). Aplikasi menyediakan antarmuka web di
`http://localhost:3000` dan REST API.

## Arsitektur

```
 Browser / autocannon
          |
 App Node.js :3000   (antarmuka web + API + router shard + koordinator 2PC)
   |        |        |
 shard0   shard1   shard2
 :5433    :5434    :5435
```

Routing: `shard_id = customer_id % SHARD_COUNT`

## Strategi fragmentasi dan alokasi

| Tabel | Strategi | Kunci shard | Alasan |
|---|---|---|---|
| customers | Fragmentasi horizontal (modulo) | customer_id | Tumbuh terus, query umumnya per pelanggan |
| orders | Fragmentasi horizontal, co-located dengan customers | customer_id | Pesanan satu pelanggan satu shard, tanpa JOIN lintas shard |
| order_items | Fragmentasi horizontal, ikut orders | customer_id | Sama seperti orders |
| products | Replikasi penuh (salinan di semua shard) | - | Kecil, jarang berubah, sering dibaca |

## Prasyarat

- Docker Desktop (Docker Compose v2) dalam keadaan berjalan
- Node.js 18 atau lebih baru

## Cara menjalankan

Perintah di bawah memakai PowerShell (Windows). Untuk Linux/Mac, perbedaannya dicatat di komentar.

```powershell
# 1. Jalankan 3 shard PostgreSQL
docker compose up -d
docker ps        # tunggu sampai ketiga container berstatus (healthy)

# 2. Buat tabel di setiap shard
Get-Content db\schema.sql | docker exec -i shard0 psql -U admin -d shop
Get-Content db\schema.sql | docker exec -i shard1 psql -U admin -d shop
Get-Content db\schema.sql | docker exec -i shard2 psql -U admin -d shop
# Linux/Mac: docker exec -i shard0 psql -U admin -d shop < db/schema.sql   (ulangi untuk shard1, shard2)

# 3. Buat tabel log koordinator 2PC (di shard0)
docker exec shard0 psql -U admin -d shop -c "CREATE TABLE IF NOT EXISTS tx_log (tx_id TEXT PRIMARY KEY, decision TEXT NOT NULL, created_at TIMESTAMP DEFAULT now());"

# 4. Pasang dependensi dan isi data dummy
cd app
npm install
$env:SHARD_COUNT=3      # Linux/Mac: export SHARD_COUNT=3
node seed.js

# 5. Jalankan server (biarkan jendela ini tetap terbuka)
node server.js
```

Setelah muncul `Server jalan di http://localhost:3000`, buka **http://localhost:3000** di browser.

Catatan:
- `tx_log` dibuat terpisah di langkah 3 karena `schema.sql` melakukan DROP pada tabel lain.
- `SHARD_COUNT` boleh 1, 2, atau 3. Jalankan `node seed.js` ulang setiap kali nilainya diganti, lalu jalankan server dengan nilai yang sama.
- Nilai pesanan dibuat acak setiap `seed.js` dijalankan, jadi total rupiah berubah, sedangkan jumlah pesanan tetap 3000.

## Antarmuka web

| Tab | Fungsi | Pola yang didemonstrasikan |
|---|---|---|
| Dashboard | Total pesanan, pendapatan, rincian per shard, pelanggan per kota | Agregasi lintas shard |
| Pelanggan | Cari satu pelanggan dan daftar pelanggan | Query satu shard dan scatter-gather |
| Produk | Katalog 100 produk beserta shard yang melayani | Tabel replika dengan failover baca |
| Transfer saldo (2PC) | Form transfer dan cek saldo | Transaksi lintas shard (2PC) |

Jika ada shard yang mati, halaman menampilkan peringatan bahwa hasil tidak lengkap.

## Endpoint API

| Endpoint | Pola | Keterangan |
|---|---|---|
| GET /health | Utilitas | Status server dan jumlah shard |
| GET /customers/:id | Query satu shard | Routing `id % N` |
| GET /customers?limit=N | Scatter-gather | Semua shard, digabung dan diurutkan di aplikasi |
| GET /products | Baca replika | Satu shard, failover ke shard lain |
| GET /stats/orders | Agregasi lintas shard | COUNT dan SUM per shard, dijumlahkan |
| GET /stats/cities | Agregasi lintas shard | GROUP BY digabung ulang |
| POST /transfer | Transaksi lintas shard (2PC) | Body: `{"from":7,"to":9,"amount":100000}` |
| POST /recover | Pemulihan 2PC | Menyelesaikan transaksi yang menggantung |
| GET /balance/:a/:b | Utilitas uji | Saldo dua pelanggan |

Parameter uji pada `/transfer`: `"failAt":"prepare"` (gagal di fase 1) atau `"crash"` (koordinator mati sebelum fase 2).

## Pengujian kegagalan node

```powershell
docker stop shard1      # lalu muat ulang halaman atau uji endpoint
docker start shard1
```

Perilaku yang diharapkan saat satu shard mati: query ke shard itu menghasilkan 503, scatter-gather dan
statistik menampilkan hasil parsial dengan penanda `partial: true`, `/products` pindah ke shard lain,
dan transfer lintas shard dibatalkan.

## Benchmark

```powershell
npx autocannon -c 20 -d 15 http://localhost:3000/customers/7
npx autocannon -c 20 -d 15 http://localhost:3000/customers
npx autocannon -c 20 -d 15 http://localhost:3000/products
```

Untuk membandingkan 1, 2, dan 3 shard: ganti `SHARD_COUNT`, jalankan `node seed.js`, jalankan ulang
`node server.js`, lalu ulangi tiga perintah di atas. Hasil lengkap ada di laporan PDF.

## Struktur repositori

```
docker-compose.yml     3 shard PostgreSQL
db/schema.sql          skema tabel
app/server.js          server web, API, router shard, 2PC
app/seed.js            pengisi data dummy sesuai SHARD_COUNT
app/public/index.html  antarmuka web
app/package.json       dependensi Node.js
.gitignore
README.md
```
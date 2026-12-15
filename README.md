\# Sistem E-Commerce Berbasis Database Terdistribusi (Sharding PostgreSQL)



Aplikasi web e-commerce dengan database terdistribusi: 3 shard PostgreSQL (Docker Compose),

routing shard di level aplikasi (Node.js + Express), dan transaksi lintas shard dengan 2PC.



\## Arsitektur



```

&#x20;autocannon / klien

&#x20;       |

&#x20;App Node.js :3000  (router + koordinator 2PC)

&#x20;  |        |        |

&#x20;shard0   shard1   shard2

&#x20;:5433    :5434    :5435

```



Routing: `shard\_id = customer\_id % SHARD\_COUNT`



\## Strategi fragmentasi dan alokasi



| Tabel | Strategi | Kunci shard | Alasan |

|---|---|---|---|

| customers | Fragmentasi horizontal (modulo) | customer\_id | Tumbuh terus, query umumnya per pelanggan |

| orders | Fragmentasi horizontal, co-located dengan customers | customer\_id | Pesanan satu pelanggan satu shard, tanpa JOIN lintas shard |

| order\_items | Fragmentasi horizontal, ikut orders | customer\_id | Sama seperti orders |

| products | Replikasi penuh (salinan di semua shard) | - | Kecil, jarang berubah, sering dibaca |



\## Prasyarat



\- Docker Desktop (Docker Compose v2)

\- Node.js 18+



\## Cara menjalankan



```bash

\# 1. Jalankan 3 shard PostgreSQL

docker compose up -d

docker ps        # tunggu semua container (healthy)



\# 2. Buat tabel di setiap shard (PowerShell)

Get-Content db\\schema.sql | docker exec -i shard0 psql -U admin -d shop

Get-Content db\\schema.sql | docker exec -i shard1 psql -U admin -d shop

Get-Content db\\schema.sql | docker exec -i shard2 psql -U admin -d shop



\# (Linux/Mac)

\# docker exec -i shard0 psql -U admin -d shop < db/schema.sql   (ulangi untuk shard1, shard2)



\# 3. Tabel log koordinator 2PC (di shard0)

docker exec shard0 psql -U admin -d shop -c "CREATE TABLE IF NOT EXISTS tx\_log (tx\_id TEXT PRIMARY KEY, decision TEXT NOT NULL, created\_at TIMESTAMP DEFAULT now());"



\# 4. Pasang dependensi dan isi data dummy

cd app

npm install

$env:SHARD\_COUNT=3      # Linux/Mac: export SHARD\_COUNT=3

node seed.js



\# 5. Jalankan server

node server.js          # http://localhost:3000

```



Ganti `SHARD\_COUNT` dengan 1, 2, atau 3 (jalankan `seed.js` ulang setiap kali mengganti).

Catatan: `tx\_log` dibuat di langkah 3 karena `schema.sql` melakukan DROP pada tabel lain.



\## Endpoint



| Endpoint | Pola | Keterangan |

|---|---|---|

| GET /customers/:id | Query satu shard | Routing `id % N` |

| GET /customers | Scatter-gather | Semua shard, digabung di aplikasi |

| GET /products | Baca replika | Satu shard, failover ke shard lain |

| GET /stats/orders | Agregasi lintas shard | COUNT dan SUM per shard, dijumlahkan |

| GET /stats/cities | Agregasi lintas shard | GROUP BY digabung ulang |

| POST /transfer | Transaksi lintas shard (2PC) | Body: `{"from":7,"to":9,"amount":100000}` |

| POST /recover | Pemulihan 2PC | Selesaikan transaksi yang menggantung |

| GET /balance/:a/:b | Utilitas uji | Lihat saldo dua customer |



Parameter uji `failAt`: `"prepare"` (gagal di fase 1) atau `"crash"` (koordinator mati sebelum fase 2).



\## Pengujian kegagalan node



```bash

docker stop shard1      # lalu uji endpoint di atas

docker start shard1

```



\## Benchmark



```bash

npx autocannon -c 20 -d 15 http://localhost:3000/customers/7

npx autocannon -c 20 -d 15 http://localhost:3000/customers

npx autocannon -c 20 -d 15 http://localhost:3000/products

```



Hasil lengkap ada di laporan PDF.



\## Struktur repositori



```

docker-compose.yml

db/schema.sql

app/server.js

app/seed.js

app/package.json

```


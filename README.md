# IoT Water Quality Dashboard (Node.js + SQLite + MQTT)

Dashboard monitoring dan kontrol kualitas air berbasis **ESP32 + HiveMQ (Self-Hosted atau HiveMQ Cloud)** dengan database **SQLite** permanen.
Backend Node.js dilengkapi **MQTT Collector & Relay 24/7** sehingga:
1. Data sensor, status perangkat, dan log aktivitas tetap terekam ke database meskipun seluruh tab browser ditutup.
2. Browser dapat terhubung lewat **Server Relay (`/api/stream` & `/api/control`)** menggunakan koneksi port `1883`/`8883` milik server tanpa mewajibkan broker membuka port WebSocket.

---

## Fitur

- **Perekaman 24/7 ke SQLite (`data/iot_dashboard.db`)**: Collector server berlangganan topik `esp32/+/data`, `esp32/+/status`, `esp32/+/heartbeat`, dan `esp32/+/control`. Data tidak hilang saat browser ditutup atau berpindah perangkat.
- **Mode Koneksi Fleksibel**: Mendukung mode **`relay`** (default via server Node.js) maupun mode **`direct`** (WebSocket `ws`/`wss` langsung dari browser).
- **Realtime Monitoring**: Suhu, kelembapan, TDS, pH, kekeruhan (Turbidity), status Online/Offline, IP, RSSI, uptime, dan grafik tren Chart.js.
- **Kontrol Aktuator**: Relay 1, Relay 2, dan Buzzer (Mute/Aktif) dengan pencatatan log aktivitas otomatis ke database.
- **Riwayat Lengkap (`history.html`)**: Filter tanggal & perangkat, ringkasan statistik rata-rata, grafik historis, paginasi, ekspor CSV lengkap, dan hapus riwayat.
- **Mode Gelap/Terang** & tampilan responsif untuk HP maupun desktop.

---

## Struktur Project

```text
iot-dashboard-static/
├── server.js             # Web server Express, REST API (/api/*), SSE stream & startup collector
├── db.js                 # Manajer database SQLite (menggunakan node:sqlite bawaan Node 24)
├── mqtt-collector.js     # Worker MQTT 24/7 (subscribe esp32/# & publish kontrol)
├── .env                  # <-- Satu-satunya file konfigurasi yang perlu diedit
├── .env.example          # Template contoh .env
├── config.js             # Fallback konfigurasi jika dijalankan tanpa backend Node.js
├── package.json
├── Dockerfile            # Image node:24-alpine
├── docker-compose.yml    # Konfigurasi Docker dengan volume data SQLite persisten
├── data/
│   └── iot_dashboard.db  # File database SQLite (otomatis dibuat saat server pertama kali jalan)
├── index.html            # Dashboard realtime
├── history.html          # Riwayat data dari SQLite
└── assets/
    ├── css/style.css
    └── js/
        ├── mqtt-client.js # Mendukung mode 'relay' (SSE) dan 'direct' (mqtt.js)
        ├── dashboard.js
        └── store.js       # Terhubung ke REST API SQLite (fallback ke localStorage bila tanpa backend)
```

---

## Lokasi & Isi Database SQLite

Database tersimpan secara lokal di:
```text
iot-dashboard-static/data/iot_dashboard.db
```
*(Saat server berjalan aktif dengan mode WAL, file pendamping `iot_dashboard.db-wal` dan `iot_dashboard.db-shm` dapat muncul sementara dan otomatis digabung saat server berhenti).*

Tabel di dalam `iot_dashboard.db`:
- **`devices`**: Daftar perangkat (`device_id`, `device_name`, `last_ip`, `last_rssi`, `last_uptime`, `last_seen`, `is_online`).
- **`sensor_data`**: Riwayat nilai `temperature`, `humidity`, `tds`, `ph`, `turbidity`, `relay1`, `relay2`, `buzzer_muted`, `created_at`.
- **`activity_logs`**: Log status perangkat online/offline dan perintah kontrol relay/buzzer.

**Cara melihat / backup database:**
- **Melihat isi**: Buka `data/iot_dashboard.db` menggunakan aplikasi gratis seperti [DB Browser for SQLite](https://sqlitebrowser.org/) atau ekstensi VS Code (*SQLite Viewer*).
- **Backup**: Cukup salin file `data/iot_dashboard.db` (disarankan saat server dihentikan sementara).

---

## 1. Konfigurasi (`.env`)

Seluruh pengaturan cukup diubah di satu file: [`.env`](.env) (salin dari [`.env.example`](.env.example) jika belum ada):

```env
PORT=8080
DB_PATH=./data/iot_dashboard.db

MQTT_HOST=100.114.125.22
MQTT_USER=admin
MQTT_PASS=hivemq

# Broker lokal/Tailscale (mqtt / 1883) atau HiveMQ Cloud (mqtts / 8883)
MQTT_COLLECTOR_PROTOCOL=mqtt
MQTT_TCP_PORT=1883

# 'relay' (via server Node.js) atau 'direct' (WebSocket langsung dari browser)
MQTT_CONNECTION_MODE=relay
MQTT_PROTOCOL=ws
MQTT_WS_PORT=8000
MQTT_PATH=/mqtt

DEVICE_ID=esp32-water-quality
DEVICES=esp32-water-quality:ESP32 Sensor Utama

HISTORY_INTERVAL_SEC=60
HISTORY_MAX_ROWS=10000
```

> - Untuk multi-perangkat, pisahkan dengan koma di `DEVICES`, misalnya: `DEVICES=esp32-water-quality:ESP32 Sensor Utama,esp32-002:ESP32 Kolam 2`.
> - Setelah mengubah `.env`, cukup restart server (`Ctrl+C` lalu `npm start`, atau `docker compose up -d`).
> - Di mode `relay`, username & password MQTT tidak dikirim ke browser (`/.env` juga diblokir dari akses HTTP).

---

## 2. Topik MQTT & Format Payload

Dashboard mendeteksi perangkat **Online** ketika ada pesan masuk pada topik berikut (bukan dari daftar Client ID di HiveMQ):

| Arah | Topik | Contoh Payload JSON |
|---|---|---|
| ESP32 → Broker | `esp32/<device_id>/data` | `{"device_id":"esp32-001","temperature":27.5,"humidity":65.2,"tds":320,"ph":7.25,"turbidity":2.45,"relay1":true,"relay2":false,"buzzer_muted":false,"uptime":12345}` |
| ESP32 → Broker | `esp32/<device_id>/status` | `{"device_id":"esp32-001","status":"online","ip":"192.168.1.50","rssi":-58,"uptime":12345}` |
| ESP32 → Broker | `esp32/<device_id>/heartbeat` | `{"device_id":"esp32-001","uptime":12345}` |
| Dashboard → ESP32 | `esp32/<device_id>/control` | `{"action":"relay1","state":true}` (atau `"relay2"`, `"buzzer"`) |

> Jika tidak ada pesan dari perangkat selama **60 detik**, status perangkat di dashboard otomatis berubah menjadi **Offline**.

---

## 3. Menjalankan

Membutuhkan **Node.js v22.5+** (direkomendasikan **Node.js 24 LTS**) karena menggunakan modul SQLite bawaan `node:sqlite` tanpa perlu kompilasi C++.

### Windows / Linux (Langsung dengan Node.js)

```bash
cd iot-dashboard-static
npm install
npm start
```

Buka browser dan akses: **`http://localhost:8080`**

### Docker & Docker Compose (CasaOS / VPS)

```bash
docker compose up -d --build
```

Folder `./data` di-mount ke `/app/data` di dalam container sehingga database `iot_dashboard.db` tetap aman saat container di-restart atau di-update.

---

## 4. Endpoint REST API (Backend)

| Method & Endpoint | Fungsi |
|---|---|
| `GET /api/health` | Status server, path database SQLite, dan status koneksi MQTT Collector |
| `GET /api/devices` | Daftar perangkat & status terakhir (`is_online`, `last_ip`, `last_rssi`, `last_seen`) |
| `GET /api/latest?device_id=...` | Data sensor terakhir, 25 titik grafik terbaru, dan 50 log aktivitas terbaru |
| `GET /api/history?device_id=...` | Data riwayat berpaginasi + rata-rata statistik (`all=1` untuk unduh CSV) |
| `DELETE /api/history?device_id=...` | Menghapus riwayat `sensor_data` |
| `GET /api/stream` | Aliran event real-time (SSE) status MQTT & pesan sensor ke browser |
| `POST /api/control` | Mengirim perintah kontrol relay/buzzer lewat Collector server |
| `GET /api/logs` / `POST /api/logs` | Membaca atau menambah log aktivitas |
| `POST /api/sensor` | Fallback penyimpanan data sensor dari browser |

---

## 5. Keamanan (Penting)

- **Gunakan user MQTT khusus**: Jika memakai `connection_mode: 'direct'`, kredensial di `config.js` terbaca oleh browser. Buat user HiveMQ dengan izin terbatas hanya untuk topik `esp32/#` (jangan gunakan akun admin utama). Dengan `connection_mode: 'relay'`, browser tidak perlu terhubung langsung ke broker.
- **Akses Publik**: Dashboard tidak memiliki login bawaan. Jika diekspos ke internet, lindungi dengan Nginx Basic Auth, Cloudflare Access, atau akses melalui Tailscale/VPN.

---

## 6. Troubleshooting

| Gejala | Penyebab / Solusi |
|---|---|
| Collector error `ECONNREFUSED ...:8883` | Broker lokal/self-hosted Anda memakai port `1883` tanpa TLS. Set `collector_protocol: 'mqtt'` dan `port_tcp: '1883'` di `config.js`. |
| Collector terhubung, tapi browser "Terputus" | Pastikan `connection_mode: 'relay'` di `config.js` lalu restart `npm start`. (Mode `direct` butuh port WebSocket broker seperti `8000` atau `8884` aktif). |
| Client ID terlihat Active di HiveMQ, tapi dashboard "Offline" | Perangkat belum mempublish pesan ke topik `esp32/<device_id>/data`, `/status`, atau `/heartbeat`. Pastikan topik & `device_id` cocok dengan `config.js`. |
| Browser ditutup tapi data tidak masuk | Pastikan proses `node server.js` (atau container Docker) tetap berjalan dan log `[Collector] Terhubung ke broker HiveMQ!` muncul. |
| Data tidak muncul setelah edit `config.js` | Restart server (`Ctrl+C` lalu `npm start`) agar Collector memuat konfigurasi baru, lalu refresh browser. |

---

## Lisensi

Proyek ini dirilis di bawah lisensi **MIT License** — lihat file [`LICENSE`](LICENSE) untuk detail lengkap.


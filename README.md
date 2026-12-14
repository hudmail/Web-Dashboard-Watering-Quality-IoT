# Water Quality Monitoring Dashboard (Node.js + SQLite + MQTT + Telegram)

Dashboard monitoring dan kontrol kualitas air berbasis **ESP32 + HiveMQ (Self-Hosted atau HiveMQ Cloud)** dengan database **SQLite** permanen dan **Bot Telegram**.
Backend Node.js dilengkapi **MQTT Collector & Relay 24/7** sehingga:
1. Data sensor, status perangkat, dan log aktivitas tetap terekam ke SQLite meskipun seluruh tab browser ditutup.
2. Browser terhubung lewat **Server Relay (`/api/stream` & `/api/control`)** menggunakan koneksi port `1883`/`8883` milik server tanpa mewajibkan broker membuka port WebSocket.

---

## Fitur

- **Monitoring 4 Sensor Utama (`index.html`)**:
  - **pH Air** (*Skala 0 - 14*)
  - **TDS** (*ppm — Estimasi Konduktivitas*)
  - **Kekeruhan / Turbidity** (*V — Tegangan Sensor Asli*)
  - **Suhu Air** (*°C — DS18B20 Waterproof*, menampilkan `ERR` bila `temp_valid: false`)
- **Grafik Tren Real-Time (30 Sampel Terakhir)**: Menu utama **`Semua Sensor (Gabungan)`** menampilkan 4 sensor dalam 1 grafik beserta legenda warna, serta pilihan tampilan per sensor.
- **Status & Kontrol**: Badge kondisi (`NORMAL` / `WARNING` / `ALERT`), status perangkat Online/Offline, dan kontrol **Buzzer** (`AKTIF` / `MUTE`).
- **Perekaman 24/7 ke SQLite (`data/iot_dashboard.db`)**: Collector server berlangganan topik `esp32/+/data`, `esp32/+/status`, `esp32/+/heartbeat`, dan `esp32/+/control`.
- **Riwayat Lengkap (`history.html`)**: Filter tanggal & perangkat, ringkasan rata-rata statistik, grafik historis Chart.js, paginasi (25 baris/halaman), ekspor CSV lengkap, dan hapus riwayat.
- **Bot Telegram (`@BotFather`)**: Cek data terbaru (`/status`), statistik 24 jam (`/riwayat`), kontrol buzzer (`/mute`, `/unmute`), tombol inline interaktif, dan notifikasi peringatan otomatis.
- **Mode Gelap/Terang**: Tema Light/Dark tersimpan di `localStorage` dan sinkron antara `index.html` dan `history.html`.
- **Firmware ESP32 (`firmware/`)**: Proyek PlatformIO siap pakai untuk ESP32 DevKit V1 (DS18B20, pH, TDS, Turbidity, LCD I2C, LED indikator, Buzzer, dan buffer offline).

---

## Struktur Project

```text
iot-dashboard-static/
├── server.js             # Web server Express, REST API (/api/*), SSE stream & startup worker
├── db.js                 # Manajer database SQLite (menggunakan node:sqlite bawaan Node 24)
├── mqtt-collector.js     # Worker MQTT 24/7 (subscribe esp32/# & publish kontrol)
├── telegram-bot.js       # Bot Telegram long-polling (@BotFather) + alert otomatis
├── .env                  # <-- Satu-satunya file konfigurasi utama yang perlu diedit
├── .env.example          # Template contoh .env
├── config.js             # Fallback konfigurasi jika dijalankan statis tanpa Node.js
├── package.json
├── Dockerfile            # Image node:24-alpine
├── docker-compose.yml    # Konfigurasi Docker dengan volume data SQLite persisten
├── LICENSE               # MIT License
├── data/
│   └── iot_dashboard.db  # File database SQLite (otomatis dibuat saat server pertama kali jalan)
├── index.html            # Dashboard realtime (4 sensor + grafik gabungan + kontrol buzzer)
├── history.html          # Riwayat data dari SQLite (filter, statistik, grafik, CSV)
├── assets/
│   ├── css/style.css     # Stylesheet tambahan
│   └── js/
│       ├── mqtt-client.js # Mendukung mode 'relay' (SSE) dan 'direct' (mqtt.js)
│       ├── dashboard.js   # Logika UI dashboard, grafik canvas & kontrol buzzer
│       └── store.js       # Terhubung ke REST API SQLite (fallback ke localStorage bila tanpa backend)
└── firmware/             # Proyek PlatformIO ESP32 DevKit V1
    ├── platformio.ini
    ├── README.md
    ├── include/
    │   ├── config.h
    │   └── secrets.example.h
    └── src/main.cpp
```

---

## Lokasi & Isi Database SQLite

Database tersimpan secara lokal di:
```text
data/iot_dashboard.db
```
*(Saat server berjalan aktif dengan mode WAL, file pendamping `iot_dashboard.db-wal` dan `iot_dashboard.db-shm` dapat muncul sementara dan otomatis digabung saat server berhenti).*

Tabel di dalam `iot_dashboard.db`:
- **`devices`**: Daftar perangkat (`device_id`, `device_name`, `last_ip`, `last_rssi`, `last_uptime`, `last_seen`, `is_online`).
- **`sensor_data`**: Riwayat nilai `temperature`, `humidity`, `tds`, `ph`, `turbidity`, `turbidity_ntu`, `relay1`, `relay2`, `buzzer_muted`, `created_at`.
- **`activity_logs`**: Log status perangkat online/offline dan perintah kontrol.

**Cara melihat / backup database:**
- **Melihat isi**: Buka `data/iot_dashboard.db` dengan [DB Browser for SQLite](https://sqlitebrowser.org/) atau ekstensi VS Code (*SQLite Viewer*), atau lihat langsung melalui `history.html`.
- **Backup**: Salin file `data/iot_dashboard.db` (disarankan saat server dihentikan sementara).

---

## 1. Konfigurasi (`.env`)

Seluruh pengaturan cukup diubah di satu file: [`.env`](.env) (salin dari [`.env.example`](.env.example) jika belum ada):

```env
PORT=8080
DB_PATH=./data/iot_dashboard.db

MQTT_HOST=xxxxxxxx.s1.eu.hivemq.cloud
MQTT_USER=username_hivemq
MQTT_PASS=password_hivemq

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

# Bot Telegram (@BotFather)
TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_CHAT_IDS=
TELEGRAM_ALERT_ENABLED=true
```

> - Untuk multi-perangkat, pisahkan dengan koma di `DEVICES`, misalnya: `DEVICES=esp32-water-quality:ESP32 Sensor Utama,esp32-002:ESP32 Kolam 2`.
> - Setelah mengubah `.env`, restart server (`Ctrl+C` lalu `npm start`, atau `docker compose up -d`).
> - Di mode `relay`, `username` & `password` MQTT tidak dikirim ke browser (`/.env` juga diblokir dari akses HTTP).

---

## 2. Topik MQTT & Format Payload

Dashboard mendeteksi perangkat **Online** ketika ada pesan masuk pada topik berikut (bukan dari daftar Client ID di HiveMQ):

| Arah | Topik | Contoh Payload JSON |
|---|---|---|
| ESP32 → Broker | `esp32/<device_id>/data` | `{"device_id":"esp32-water-quality","ph":7.25,"tds":320,"turbidity_voltage":3.45,"turbidity_ntu":245.3,"water_temperature":27.5,"temp_valid":true,"status":"NORMAL","buzzer_muted":false,"uptime_sec":12345}` |
| ESP32 → Broker | `esp32/<device_id>/status` | `{"device_id":"esp32-water-quality","status":"online","ip":"192.168.1.50","rssi":-58,"uptime":12345}` |
| ESP32 → Broker | `esp32/<device_id>/heartbeat` | `{"device_id":"esp32-water-quality","uptime":12345}` |
| Dashboard/Bot → ESP32 | `esp32/<device_id>/control` | `{"action":"buzzer","state":true}` (`true` = AKTIF, `false` = MUTE) |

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

### Firmware ESP32 (PlatformIO)

Lihat panduan lengkap di [`firmware/README.md`](firmware/README.md):
1. Buka folder `firmware/` di VS Code dengan ekstensi **PlatformIO**.
2. Salin `firmware/include/secrets.example.h` menjadi `firmware/include/secrets.h`, lalu isi Wi-Fi dan kredensial MQTT.
3. Pastikan `DEVICE_ID` di `firmware/include/config.h` sama dengan `DEVICE_ID` di `.env` server.
4. Build & upload ke ESP32 DevKit V1.

---

## 4. Endpoint REST API (Backend)

| Method & Endpoint | Fungsi |
|---|---|
| `GET /api/health` | Status server, path database SQLite, status MQTT Collector & status Bot Telegram |
| `GET /api/devices` | Daftar perangkat & status terakhir (`is_online`, `last_ip`, `last_rssi`, `last_seen`) |
| `GET /api/latest?device_id=...` | Data sensor terakhir dan hingga 30 titik grafik terbaru |
| `GET /api/history?device_id=...` | Data riwayat berpaginasi + rata-rata statistik (`all=1` untuk unduh CSV) |
| `DELETE /api/history?device_id=...` | Menghapus riwayat `sensor_data` |
| `GET /api/stream` | Aliran event real-time (SSE) status MQTT & pesan sensor ke browser |
| `POST /api/control` | Mengirim perintah kontrol buzzer lewat Collector server |
| `GET /api/logs` / `POST /api/logs` | Membaca atau menambah log aktivitas |
| `POST /api/sensor` | Fallback penyimpanan data sensor dari browser |

---

## 5. Bot Telegram (`@BotFather`)

Dashboard dapat dipantau dan dikontrol langsung lewat Telegram (menggunakan long-polling tanpa perlu domain/port publik):

1. Buka Telegram, cari **`@BotFather`**, kirim `/newbot`, lalu ikuti petunjuk hingga mendapatkan **Bot Token**.
2. Masukkan token ke file `.env`:
   ```env
   TELEGRAM_BOT_TOKEN=123456789:ABCdef...
   TELEGRAM_ALLOWED_CHAT_IDS=
   TELEGRAM_ALERT_ENABLED=true
   ```
3. Restart server (`npm start`), buka bot Anda di Telegram, lalu kirim `/id` untuk melihat **Chat ID** Anda.
4. Masukkan Chat ID tersebut ke `TELEGRAM_ALLOWED_CHAT_IDS=` di `.env` lalu restart server agar hanya akun Anda yang bisa mengakses bot dan menerima notifikasi otomatis saat status air **WARNING / ALERT**.

Perintah bot: `/start`, `/status`, `/riwayat`, `/mute`, `/unmute`, `/buzzer on|off`, `/id`.

---

## 6. Keamanan (Penting)

- **Gunakan mode `relay` & `.env`**: Pada mode `relay` (default), kredensial MQTT di `.env` tidak pernah dikirim ke browser dan akses HTTP ke `/.env`, `/server.js`, `/db.js`, `/telegram-bot.js`, serta `/data/*` diblokir (`404`).
- **Jika memakai mode `direct`**: Kredensial dapat terbaca browser—buat user HiveMQ khusus dengan izin terbatas hanya pada topik `esp32/#`.
- **Akses Publik**: Dashboard tidak memiliki login bawaan. Jika diekspos ke internet, lindungi dengan Nginx Basic Auth, Cloudflare Access, atau akses melalui Tailscale/VPN.

---

## 7. Troubleshooting

| Gejala | Penyebab / Solusi |
|---|---|
| Collector error `ECONNREFUSED ...:8883` | Broker lokal/self-hosted Anda memakai port `1883` tanpa TLS. Set `MQTT_COLLECTOR_PROTOCOL=mqtt` dan `MQTT_TCP_PORT=1883` di `.env`. |
| Collector terhubung, tapi browser "TERPUTUS" | Pastikan `MQTT_CONNECTION_MODE=relay` di `.env` lalu restart `npm start`. (Mode `direct` butuh port WebSocket broker seperti `8000` atau `8884` aktif). |
| Client ID terlihat Active di HiveMQ, tapi dashboard "Offline" | Perangkat belum mempublish pesan ke topik `esp32/<device_id>/data`, `/status`, atau `/heartbeat`. Pastikan topik & `DEVICE_ID` cocok dengan `.env`. |
| Browser ditutup tapi data tidak masuk | Pastikan proses `node server.js` (atau container Docker) tetap berjalan dan log `[Collector] Terhubung ke broker HiveMQ!` muncul. |
| Data tidak berubah setelah edit `.env` | Restart server (`Ctrl+C` lalu `npm start`) agar konfigurasi baru dimuat, lalu refresh browser. |

---

## Lisensi

Proyek ini dirilis di bawah lisensi **MIT License** — lihat file [`LICENSE`](LICENSE) untuk detail lengkap.

# Firmware ESP32 (PlatformIO)

Firmware ESP32 DevKit V1 untuk dashboard ini. Dashboard di folder induk tidak diubah.

## Setup

1. Buka folder `firmware/` di VS Code + PlatformIO.
2. Salin `include/secrets.example.h` menjadi `include/secrets.h`, isi Wi-Fi dan kredensial MQTT
   (samakan dengan `MQTT_USER` / `MQTT_PASS` di `.env` dashboard). `secrets.h` sudah di-.gitignore.
3. Di `include/config.h`, pastikan `DEVICE_ID` sama dengan `DEVICE_ID` di `.env` dashboard
   (default: `esp32-water-quality`), dan cek `MQTT_HOST`/`MQTT_PORT` (portproxy hotspot Windows).
4. Upload, lalu buka Serial Monitor (115200).

## Topik MQTT

| Arah | Topik | Isi |
|---|---|---|
| ESP32 → broker | `esp32/<id>/data` | ph, tds, turbidity_voltage (V), water_temperature, temp_valid, status, buzzer_muted, uptime (tiap 5 dtk) |
| ESP32 → broker | `esp32/<id>/status` | online + ip, rssi, uptime (retained, saat connect); LWT `offline` |
| ESP32 → broker | `esp32/<id>/heartbeat` | uptime (tiap 15 dtk) |
| ESP32 → broker | `esp32/<id>/backfill` | data yang tertahan saat offline (belum dibaca collector) |
| Dashboard → ESP32 | `esp32/<id>/control` | `{"action":"buzzer","state":true}` (true = aktif, false = mute) |

Kalibrasi pH dan TDS di `config.h` masih placeholder.

// Salin file ini menjadi include/secrets.h lalu isi nilainya.
// secrets.h sudah di-.gitignore agar password tidak ikut ter-commit.
#pragma once

#define WIFI_SSID  "NAMA_HOTSPOT_WINDOWS_2.4GHZ"
#define WIFI_PASS  "PASSWORD_HOTSPOT_WINDOWS"

// Samakan dengan MQTT_USER / MQTT_PASS di .env dashboard.
// Kosongkan ("") jika HiveMQ CE berjalan anonymous.
#define MQTT_USER  ""
#define MQTT_PASS  ""

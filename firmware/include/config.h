#pragma once
/*
 * Konfigurasi non-rahasia: broker, topik, pin, kalibrasi, ambang batas.
 * Kredensial Wi-Fi/MQTT ada di secrets.h.
 */

// ===================== 1. BROKER & TOPIK ====================================
// IP gateway Mobile Hotspot Windows -> netsh portproxy -> Tailscale -> HiveMQ CE
#define MQTT_HOST   "192.168.137.1"
#define MQTT_PORT   1883

// Harus SAMA dengan DEVICE_ID di .env dashboard (Web-Dashboard-Watering-Quality-IoT)
#define DEVICE_ID   "esp32-water-quality"
#define FW_VERSION  "1.2.0"

// Topik yang dipakai dashboard + MQTT collector (lihat README dashboard)
#define TOPIC_DATA      "esp32/" DEVICE_ID "/data"       // data sensor live
#define TOPIC_STATUS    "esp32/" DEVICE_ID "/status"     // online/offline, ip, rssi, uptime
#define TOPIC_HEARTBEAT "esp32/" DEVICE_ID "/heartbeat"  // penanda masih hidup
#define TOPIC_CONTROL   "esp32/" DEVICE_ID "/control"    // {"action":"buzzer","state":true|false}
// Data yang tertahan saat offline (dikirim susulan, bukan sebagai data live).
// Belum dibaca dashboard/collector, jadi tidak mengacaukan tampilan realtime.
#define TOPIC_BACKFILL  "esp32/" DEVICE_ID "/backfill"

#define NTP_SERVER  "pool.ntp.org"

// ===================== 2. PIN ===============================================
constexpr int PIN_PH         = 34;  // ADC1_CH6 (divider 10k/15k)
constexpr int PIN_TURBIDITY  = 35;  // ADC1_CH7 (divider 10k/15k)
constexpr int PIN_TDS        = 32;  // ADC1_CH4
constexpr int PIN_DS18B20    = 4;   // OneWire + pull-up 4.7k

constexpr int PIN_LED_GREEN  = 26;
constexpr int PIN_LED_YELLOW = 27;
constexpr int PIN_LED_RED    = 14;
constexpr int PIN_BUZZER     = 25;

// true = modul buzzer 3-pin bunyi saat LOW (mayoritas)
constexpr bool BUZZER_ACTIVE_LOW = true;
constexpr int  BUZZER_ON  = BUZZER_ACTIVE_LOW ? 0 : 1;
constexpr int  BUZZER_OFF = BUZZER_ACTIVE_LOW ? 1 : 0;

constexpr uint8_t LCD_ADDR = 0x27;  // ganti 0x3F jika LCD tidak menyala

// ===================== 3. KALIBRASI (PLACEHOLDER) ===========================
constexpr float DIVIDER_RATIO = 0.6f;   // 15k / (10k + 15k)

constexpr float PH_V_NEUTRAL  = 2.50f;  // tegangan sensor (V) pada pH 7.0
constexpr float PH_SLOPE      = -5.70f; // pH per Volt
constexpr float TDS_K_VALUE   = 1.00f;
constexpr int   ADC_SAMPLES   = 20;

// ===================== 4. AMBANG BATAS LOKAL (LED/BUZZER) ===================
constexpr float PH_NORMAL_MIN    = 6.5f;
constexpr float PH_NORMAL_MAX    = 8.5f;
constexpr float PH_ALERT_MIN     = 5.5f;
constexpr float PH_ALERT_MAX     = 9.5f;
constexpr float TDS_WARN_MAX     = 300.0f;
constexpr float TDS_ALERT_MAX    = 1000.0f;
constexpr float TURB_V_WARN_MIN  = 2.50f;  // makin rendah = makin keruh
constexpr float TURB_V_ALERT_MIN = 1.50f;
constexpr float TEMP_WARN_MIN    = 15.0f;
constexpr float TEMP_WARN_MAX    = 35.0f;

// ===================== 4b. TURBIDITY -> NTU =================================
// Tegangan sensor (V) diubah ke NTU dengan interpolasi tabel di bawah.
// Nilai bawaan = perkiraan dari kurva datasheet modul turbidity analog umum (PLACEHOLDER).
// Langkah kalibrasi cepat: ukur tegangan di air JERNIH (LCD halaman 2 / Serial),
// lalu isi TURB_V_CLEAR. Untuk hasil lebih akurat, ganti isi tabel dengan titik
// ukurmu sendiri (tegangan di larutan standar NTU), urut dari tegangan TERTINGGI ke terendah.
constexpr float TURB_V_CLEAR     = 4.20f;  // tegangan sensor di air jernih (0 NTU)
constexpr float TURB_V_CLEAR_REF = 4.20f;  // tegangan jernih yang dipakai tabel (jangan diubah
                                           // kecuali tabel diganti dengan titik ukurmu sendiri)
constexpr int   TURB_CAL_POINTS  = 6;
constexpr float TURB_CAL_V[TURB_CAL_POINTS]   = {4.20f, 4.10f, 4.00f, 3.50f, 3.00f, 2.50f};  // Volt, menurun
constexpr float TURB_CAL_NTU[TURB_CAL_POINTS] = {0.0f, 356.0f, 690.0f, 2020.0f, 2790.0f, 3000.0f};

// ===================== 5. INTERVAL (ms) =====================================
constexpr unsigned long INTERVAL_SENSOR_MS  = 2000;
constexpr unsigned long INTERVAL_LCD_MS     = 3000;
constexpr unsigned long INTERVAL_MQTT_MS    = 5000;
constexpr unsigned long INTERVAL_FLUSH_MS   = 250;
constexpr unsigned long INTERVAL_HEARTBEAT_MS = 15000;
constexpr unsigned long INTERVAL_NET_RETRY  = 10000;

constexpr int BUFFER_CAPACITY = 500;  // ~41 menit offline @5 dtk

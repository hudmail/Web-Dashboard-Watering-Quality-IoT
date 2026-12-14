/*
 * ============================================================================
 * Water Quality Monitoring - IoT Multi-Parameter System
 * Controller : ESP32 DevKit V1 (PlatformIO / Arduino)
 * Sensors    : PH-4502C (GPIO34), Turbidity (GPIO35), TDS (GPIO32), DS18B20 (GPIO4)
 * Local UI   : LCD 16x2 I2C (GPIO21/22), 3 LED (GPIO26/27/14), Buzzer (GPIO25)
 * Network    : Wi-Fi Hotspot -> portproxy 192.168.137.1:1883 -> Tailscale -> HiveMQ CE
 *
 * Kompatibel dengan Web-Dashboard-Watering-Quality-IoT (Node.js + SQLite):
 *   publish   esp32/<DEVICE_ID>/data       data sensor live (turbidity_voltage + turbidity_ntu)
 *   publish   esp32/<DEVICE_ID>/status     online/offline + ip, rssi, uptime (retained, LWT)
 *   publish   esp32/<DEVICE_ID>/heartbeat  tiap 15 detik
 *   subscribe esp32/<DEVICE_ID>/control    {"action":"buzzer","state":true|false}
 * ============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <time.h>

#include "config.h"
#include "secrets.h"

LiquidCrystal_I2C lcd(LCD_ADDR, 16, 2);

// ===================== STRUKTUR DATA & RAM RING BUFFER ======================
enum SystemState : uint8_t { STATE_NORMAL = 0, STATE_WARNING = 1, STATE_ALERT = 2 };

struct SensorData {
  float       ph;
  float       tds;
  float       turbidityVoltage;
  float       turbidityNtu;
  float       waterTemp;
  bool        tempValid;
  SystemState state;
};

struct BufferedRecord {
  float   ph;
  float   tds;
  float   turbidityVoltage;
  float   turbidityNtu;
  float   waterTemp;
  bool    tempValid;
  uint8_t state;
  long    timestamp;  // epoch UTC; 0 jika NTP belum sinkron
};

BufferedRecord ramBuffer[BUFFER_CAPACITY];
int bufHead = 0, bufTail = 0, bufCount = 0;

// ===================== OBJEK & VARIABEL GLOBAL ==============================
OneWire oneWire(PIN_DS18B20);
DallasTemperature tempSensor(&oneWire);
WiFiClient espClient;
PubSubClient mqttClient(espClient);

SensorData currentData = {7.0f, 0.0f, 0.0f, 0.0f, 25.0f, false, STATE_NORMAL};

unsigned long lastSensorMillis = 0, lastLcdMillis = 0, lastMqttMillis = 0;
unsigned long lastFlushMillis = 0, lastNetRetry = 0, lastBuzzerMillis = 0, lastHeartbeatMillis = 0;

int  lcdPage      = 0;
bool buzzerMuted  = false;
bool buzzerActive = false;

// ===================== PROTOTIPE ============================================
float       readAdcVoltage(int pin);
float       voltageToNtu(float sensorVolt);
void        readAllSensors();
void        evaluateStatus();
void        updateLeds();
void        updateBuzzer();
void        updateLcd();
const char* stateToString(SystemState st);
void        pushToBuffer(const SensorData& d, long epochTime);
void        fillSensorJson(JsonDocument& doc, const BufferedRecord& rec);
bool        publishLive(const BufferedRecord& rec);
bool        publishBackfill(const BufferedRecord& rec);
void        publishStatus();
void        publishHeartbeat();
void        handleDataDispatch();
void        flushBufferGradually();
void        setBuzzerMuted(bool muted);
void        mqttCallback(char* topic, byte* payload, unsigned int length);
void        maintainNetwork();

// ===================== SENSOR ===============================================
float readAdcVoltage(int pin) {
  uint32_t sumMv = 0;
  for (int i = 0; i < ADC_SAMPLES; i++) {
    sumMv += analogReadMilliVolts(pin);
    delay(2);
  }
  return (sumMv / (float)ADC_SAMPLES) / 1000.0f;
}

// Tegangan sensor turbidity (V) -> NTU: geser dengan TURB_V_CLEAR, lalu interpolasi linear tabel kalibrasi
float voltageToNtu(float sensorVolt) {
  float v = sensorVolt + (TURB_V_CLEAR_REF - TURB_V_CLEAR);
  if (v >= TURB_CAL_V[0]) return TURB_CAL_NTU[0];
  if (v <= TURB_CAL_V[TURB_CAL_POINTS - 1]) return TURB_CAL_NTU[TURB_CAL_POINTS - 1];
  for (int i = 1; i < TURB_CAL_POINTS; i++) {
    if (v >= TURB_CAL_V[i]) {
      float frac = (v - TURB_CAL_V[i]) / (TURB_CAL_V[i - 1] - TURB_CAL_V[i]);
      return TURB_CAL_NTU[i] + frac * (TURB_CAL_NTU[i - 1] - TURB_CAL_NTU[i]);
    }
  }
  return TURB_CAL_NTU[TURB_CAL_POINTS - 1];
}

void readAllSensors() {
  // 1. Suhu (DS18B20, non-blocking): ambil hasil request sebelumnya, minta yang baru
  float t = tempSensor.getTempCByIndex(0);
  tempSensor.requestTemperatures();
  if (t == DEVICE_DISCONNECTED_C || t < -10.0f || t > 85.0f) {
    currentData.tempValid = false;
  } else {
    currentData.waterTemp = t;
    currentData.tempValid = true;
  }
  float compTemp = currentData.tempValid ? currentData.waterTemp : 25.0f;

  // 2. pH
  float vPh = readAdcVoltage(PIN_PH) / DIVIDER_RATIO;
  currentData.ph = constrain(7.0f + ((vPh - PH_V_NEUTRAL) * PH_SLOPE), 0.0f, 14.0f);

  // 3. Turbidity: Volt (dibaca dashboard) + NTU (hasil konversi kalibrasi)
  currentData.turbidityVoltage = readAdcVoltage(PIN_TURBIDITY) / DIVIDER_RATIO;
  currentData.turbidityNtu     = voltageToNtu(currentData.turbidityVoltage);

  // 4. TDS (kompensasi suhu 2%/C)
  float vTds     = readAdcVoltage(PIN_TDS);
  float compVolt = vTds / (1.0f + 0.02f * (compTemp - 25.0f));
  float tdsVal   = (133.42f * compVolt * compVolt * compVolt
                  - 255.86f * compVolt * compVolt
                  + 857.39f * compVolt) * 0.5f * TDS_K_VALUE;
  currentData.tds = (tdsVal < 0.0f) ? 0.0f : tdsVal;

  evaluateStatus();
}

// ===================== STATUS, LED, BUZZER ==================================
void evaluateStatus() {
  if (currentData.ph < PH_ALERT_MIN || currentData.ph > PH_ALERT_MAX ||
      currentData.tds > TDS_ALERT_MAX ||
      currentData.turbidityVoltage < TURB_V_ALERT_MIN) {
    currentData.state = STATE_ALERT;
    return;
  }
  if (!currentData.tempValid ||
      currentData.ph < PH_NORMAL_MIN || currentData.ph > PH_NORMAL_MAX ||
      currentData.tds > TDS_WARN_MAX ||
      currentData.turbidityVoltage < TURB_V_WARN_MIN ||
      currentData.waterTemp < TEMP_WARN_MIN || currentData.waterTemp > TEMP_WARN_MAX) {
    currentData.state = STATE_WARNING;
    return;
  }
  currentData.state = STATE_NORMAL;
}

void updateLeds() {
  digitalWrite(PIN_LED_GREEN,  currentData.state == STATE_NORMAL  ? HIGH : LOW);
  digitalWrite(PIN_LED_YELLOW, currentData.state == STATE_WARNING ? HIGH : LOW);
  digitalWrite(PIN_LED_RED,    currentData.state == STATE_ALERT   ? HIGH : LOW);
}

void setBuzzerMuted(bool muted) {
  buzzerMuted = muted;
  if (muted) {
    digitalWrite(PIN_BUZZER, BUZZER_OFF);
    buzzerActive = false;
  }
}

void updateBuzzer() {
  if (buzzerMuted || currentData.state == STATE_NORMAL) {
    digitalWrite(PIN_BUZZER, BUZZER_OFF);
    buzzerActive = false;
    return;
  }
  unsigned long now = millis();
  if (currentData.state == STATE_WARNING) {
    unsigned long interval = buzzerActive ? 150 : 3850;  // beep singkat tiap 4 detik
    if (now - lastBuzzerMillis >= interval) {
      buzzerActive = !buzzerActive;
      digitalWrite(PIN_BUZZER, buzzerActive ? BUZZER_ON : BUZZER_OFF);
      lastBuzzerMillis = now;
    }
  } else if (now - lastBuzzerMillis >= 300) {            // ALERT: beep cepat
    buzzerActive = !buzzerActive;
    digitalWrite(PIN_BUZZER, buzzerActive ? BUZZER_ON : BUZZER_OFF);
    lastBuzzerMillis = now;
  }
}

// ===================== LCD 16x2 (3 HALAMAN) =================================
const char* stateToString(SystemState st) {
  switch (st) {
    case STATE_NORMAL:  return "NORMAL";
    case STATE_WARNING: return "WARNING";
    case STATE_ALERT:   return "ALERT";
    default:            return "UNKNOWN";
  }
}

void updateLcd() {
  lcd.clear();
  if (lcdPage == 0) {
    lcd.setCursor(0, 0); lcd.print("pH  : "); lcd.print(currentData.ph, 2);
    lcd.setCursor(0, 1); lcd.print("TDS : "); lcd.print(currentData.tds, 0); lcd.print(" ppm");
  } else if (lcdPage == 1) {
    lcd.setCursor(0, 0); lcd.print("Turb: "); lcd.print(currentData.turbidityNtu, 1); lcd.print(" NTU");
    lcd.setCursor(0, 1); lcd.print("Volt: "); lcd.print(currentData.turbidityVoltage, 2); lcd.print(" V");
  } else if (lcdPage == 2) {
    lcd.setCursor(0, 0); lcd.print("Temp: ");
    if (currentData.tempValid) {
      lcd.print(currentData.waterTemp, 1); lcd.print((char)223); lcd.print("C");
    } else {
      lcd.print("ERR");
    }
    lcd.setCursor(0, 1); lcd.print("Stat: "); lcd.print(stateToString(currentData.state));
  } else {
    lcd.setCursor(0, 0); lcd.print("WiFi: "); lcd.print(WiFi.status() == WL_CONNECTED ? "OK" : "--");
    lcd.setCursor(0, 1);
    if (WiFi.status() != WL_CONNECTED) {
      lcd.print("OFFLINE B:"); lcd.print(bufCount);
    } else if (mqttClient.connected()) {
      if (bufCount > 0) { lcd.print("SYNC BUF:"); lcd.print(bufCount); }
      else              { lcd.print("Net : MQTT OK"); }
    } else {
      lcd.print("NO MQTT B:"); lcd.print(bufCount);
    }
  }
  lcdPage = (lcdPage + 1) % 4;
}

// ===================== RAM RING BUFFER & MQTT ===============================
void pushToBuffer(const SensorData& d, long epochTime) {
  ramBuffer[bufHead] = {
    d.ph, d.tds, d.turbidityVoltage, d.turbidityNtu, d.waterTemp,
    d.tempValid, static_cast<uint8_t>(d.state), epochTime
  };
  bufHead = (bufHead + 1) % BUFFER_CAPACITY;
  if (bufCount < BUFFER_CAPACITY) bufCount++;
  else bufTail = (bufTail + 1) % BUFFER_CAPACITY;  // penuh: timpa tertua (FIFO)
}

// Field mengikuti dashboard.js / mqtt-collector.js
void fillSensorJson(JsonDocument& doc, const BufferedRecord& rec) {
  doc["device_id"]         = DEVICE_ID;
  doc["ph"]                = round(rec.ph * 100.0f) / 100.0f;
  doc["tds"]               = round(rec.tds * 10.0f) / 10.0f;
  doc["turbidity_voltage"] = round(rec.turbidityVoltage * 100.0f) / 100.0f;
  doc["turbidity_ntu"]     = round(rec.turbidityNtu * 10.0f) / 10.0f;
  doc["temp_valid"]        = rec.tempValid;
  if (rec.tempValid) doc["water_temperature"] = round(rec.waterTemp * 10.0f) / 10.0f;
  else               doc["water_temperature"] = nullptr;
  doc["status"]            = stateToString(static_cast<SystemState>(rec.state));
  doc["timestamp"]         = rec.timestamp;
}

bool publishLive(const BufferedRecord& rec) {
  JsonDocument doc;
  fillSensorJson(doc, rec);
  doc["buzzer_muted"] = buzzerMuted;
  doc["uptime"]       = millis() / 1000;  // detik

  char payload[320];
  serializeJson(doc, payload, sizeof(payload));
  bool ok = mqttClient.publish(TOPIC_DATA, payload);
  if (ok) Serial.printf("[MQTT PUB] %s\n", payload);
  return ok;
}

bool publishBackfill(const BufferedRecord& rec) {
  JsonDocument doc;
  fillSensorJson(doc, rec);
  doc["buffered"] = true;

  char payload[320];
  serializeJson(doc, payload, sizeof(payload));
  bool ok = mqttClient.publish(TOPIC_BACKFILL, payload);
  if (ok) Serial.printf("[BACKFILL] %s\n", payload);
  return ok;
}

// Hanya dikirim saat (re)connect: collector mencatat setiap pesan status ke log aktivitas
void publishStatus() {
  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["status"]    = "online";
  doc["ip"]        = WiFi.localIP().toString();
  doc["rssi"]      = WiFi.RSSI();
  doc["uptime"]    = millis() / 1000;
  doc["fw"]        = FW_VERSION;

  char payload[256];
  serializeJson(doc, payload, sizeof(payload));
  mqttClient.publish(TOPIC_STATUS, payload, true);  // retained
}

void publishHeartbeat() {
  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["uptime"]    = millis() / 1000;

  char payload[96];
  serializeJson(doc, payload, sizeof(payload));
  mqttClient.publish(TOPIC_HEARTBEAT, payload);
}

void handleDataDispatch() {
  time_t nowEpoch = 0;
  time(&nowEpoch);
  long ts = (nowEpoch > 1700000000L) ? static_cast<long>(nowEpoch) : 0;  // 0 = NTP belum sinkron

  BufferedRecord rec = {
    currentData.ph, currentData.tds, currentData.turbidityVoltage, currentData.turbidityNtu,
    currentData.waterTemp, currentData.tempValid, static_cast<uint8_t>(currentData.state), ts
  };

  // Online: kirim live. Offline / gagal kirim: simpan ke RAM untuk dikirim susulan.
  if (mqttClient.connected() && publishLive(rec)) return;

  pushToBuffer(currentData, ts);
  Serial.printf("[BUFFER] Disimpan ke RAM (antrean: %d)\n", bufCount);
}

void flushBufferGradually() {
  if (!mqttClient.connected() || bufCount == 0) return;
  unsigned long now = millis();
  if (now - lastFlushMillis < INTERVAL_FLUSH_MS) return;
  lastFlushMillis = now;

  if (publishBackfill(ramBuffer[bufTail])) {
    bufTail = (bufTail + 1) % BUFFER_CAPACITY;
    bufCount--;
  }
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String msg;
  msg.reserve(length);
  for (unsigned int i = 0; i < length; i++) msg += static_cast<char>(payload[i]);
  msg.trim();
  Serial.printf("[MQTT CMD] %s: %s\n", topic, msg.c_str());

  if (strcmp(topic, TOPIC_CONTROL) != 0) return;

  // {"action":"buzzer","state":true}  -> state true = buzzer AKTIF (tidak mute)
  JsonDocument doc;
  if (deserializeJson(doc, msg.c_str())) {
    Serial.println("[MQTT CMD] JSON tidak valid");
    return;
  }
  const char* action = doc["action"] | "";
  bool state = doc["state"] | false;

  if (strcmp(action, "buzzer") == 0) {
    setBuzzerMuted(!state);
    lastMqttMillis = 0;  // kirim data segera agar tombol di dashboard terkonfirmasi
  } else {
    Serial.printf("[MQTT CMD] aksi '%s' tidak tersedia di hardware ini\n", action);
  }
}

void maintainNetwork() {
  unsigned long now = millis();
  if (now - lastNetRetry < INTERVAL_NET_RETRY) return;
  lastNetRetry = now;

  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[NET] Menghubungkan Wi-Fi Hotspot...");
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    return;
  }

  if (!mqttClient.connected()) {
    Serial.println("[MQTT] Menghubungkan ke HiveMQ CE...");
    const char* lwt = "{\"device_id\":\"" DEVICE_ID "\",\"status\":\"offline\"}";
    bool connected;

    if (strlen(MQTT_USER) > 0) {
      connected = mqttClient.connect(DEVICE_ID, MQTT_USER, MQTT_PASS, TOPIC_STATUS, 1, true, lwt);
    } else {
      connected = mqttClient.connect(DEVICE_ID, TOPIC_STATUS, 1, true, lwt);
    }

    if (connected) {
      Serial.println("[MQTT] Terhubung ke HiveMQ CE!");
      mqttClient.subscribe(TOPIC_CONTROL, 1);
      publishStatus();
      lastHeartbeatMillis = now;
    } else {
      Serial.printf("[MQTT] Gagal, rc=%d (mode lokal & RAM buffer aktif)\n", mqttClient.state());
    }
  }
}

// ===================== SETUP & LOOP =========================================
void setup() {
  Serial.begin(115200);

  pinMode(PIN_LED_GREEN,  OUTPUT);
  pinMode(PIN_LED_YELLOW, OUTPUT);
  pinMode(PIN_LED_RED,    OUTPUT);
  digitalWrite(PIN_BUZZER, BUZZER_OFF);  // set level dulu sebelum OUTPUT agar tidak berbunyi saat boot
  pinMode(PIN_BUZZER, OUTPUT);
  digitalWrite(PIN_LED_GREEN,  LOW);
  digitalWrite(PIN_LED_YELLOW, LOW);
  digitalWrite(PIN_LED_RED,    LOW);

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

  tempSensor.begin();
  tempSensor.setWaitForConversion(false);
  tempSensor.requestTemperatures();

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0); lcd.print("Water Quality");
  lcd.setCursor(0, 1); lcd.print("Monitoring IoT");

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  configTime(0, 0, NTP_SERVER);

  mqttClient.setServer(MQTT_HOST, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(512);
  mqttClient.setKeepAlive(30);

  delay(800);  // tunggu konversi DS18B20 pertama
  readAllSensors();
  updateLeds();
}

void loop() {
  unsigned long now = millis();

  // 1. Monitoring lokal (tetap jalan saat offline)
  if (now - lastSensorMillis >= INTERVAL_SENSOR_MS) {
    lastSensorMillis = now;
    readAllSensors();
    updateLeds();
    Serial.printf("[LOCAL] pH: %.2f | TDS: %.1f ppm | Turb: %.2f V = %.1f NTU | Temp: %.1f C | %s\n",
                  currentData.ph, currentData.tds, currentData.turbidityVoltage,
                  currentData.turbidityNtu, currentData.waterTemp, stateToString(currentData.state));
  }

  updateBuzzer();

  if (now - lastLcdMillis >= INTERVAL_LCD_MS) {
    lastLcdMillis = now;
    updateLcd();
  }

  // 2. Kirim data periodik (live, atau masuk RAM buffer jika offline)
  if (now - lastMqttMillis >= INTERVAL_MQTT_MS) {
    lastMqttMillis = now;
    handleDataDispatch();
  }

  // 3. Koneksi, heartbeat, data susulan
  maintainNetwork();
  if (mqttClient.connected()) {
    mqttClient.loop();
    if (now - lastHeartbeatMillis >= INTERVAL_HEARTBEAT_MS) {
      lastHeartbeatMillis = now;
      publishHeartbeat();
    }
    flushBufferGradually();
  }
}

// ============================================================
// Konfigurasi Fallback (Static Mode tanpa Node.js)
// Jika menjalankan lewat Node.js (`npm start`), ubah pengaturan di file `.env`.
// ============================================================
window.MQTT_CONFIG = {
  host: 'xxxxxxxx.s1.eu.hivemq.cloud',
  connection_mode: 'direct',
  protocol: 'wss',
  port_ws: '8884',
  path: '/mqtt',
  collector_protocol: 'mqtts',
  port_tcp: '8883',
  username: '',
  password: '',
  device_id: 'esp32-001'
};

window.DEVICES = [
  { device_id: 'esp32-001', name: 'ESP32 Sensor Utama' }
];

window.HISTORY_INTERVAL_SEC = 60;
window.HISTORY_MAX_ROWS = 10000;

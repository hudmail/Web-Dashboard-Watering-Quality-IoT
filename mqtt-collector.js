/**
 * ============================================================
 * MQTT Background Collector & Relay - IoT Water Quality Dashboard
 * ============================================================
 * Berjalan di sisi server (Node.js) dan terhubung ke HiveMQ 24/7.
 * 1. Merekam data sensor, status, dan kontrol ke SQLite.
 * 2. Memancarkan event real-time ke browser melalui SSE (/api/stream)
 *    dan meneruskan perintah kontrol (/api/control), sehingga browser
 *    tetap terhubung meskipun broker tidak membuka port WebSocket.
 * ============================================================
 */

'use strict';

const EventEmitter = require('node:events');
const mqtt = require('mqtt');

class MqttCollector extends EventEmitter {
    /**
     * @param {Object} options
     * @param {Object} options.mqttConfig Konfigurasi HiveMQ dari config.js / env
     * @param {import('./db')} options.db Instance IoTDatabase
     * @param {number} options.historyIntervalSec Interval penyimpanan (detik)
     * @param {number} options.historyMaxRows Batas maksimum baris sensor_data
     */
    constructor({ mqttConfig, db, historyIntervalSec = 60, historyMaxRows = 10000 }) {
        super();
        this.config = mqttConfig;
        this.db = db;
        this.historyIntervalSec = historyIntervalSec;
        this.historyMaxRows = historyMaxRows;
        this.client = null;
        this.connected = false;
        this.statusState = 'disconnected';
        this.lastError = null;
        this.stats = {
            messagesReceived: 0,
            rowsSaved: 0,
            lastMessageAt: null
        };
        this.offlineTimer = null;
    }

    /**
     * Memulai koneksi MQTT di background
     */
    start() {
        const host = (this.config.host || '').trim();
        if (!host || host === 'xxxxxxxx.s1.eu.hivemq.cloud') {
            this.lastError = 'Host HiveMQ belum dikonfigurasi di config.js atau environment variable MQTT_HOST.';
            console.warn('[Collector] PERINGATAN:', this.lastError);
            console.warn('[Collector] Server web & API database tetap berjalan, tetapi perekam MQTT 24/7 menunggu konfigurasi HiveMQ.');
            return;
        }

        // Tentukan protokol collector: mqtt (1883), mqtts (8883), ws, atau wss
        let proto = (this.config.collector_protocol || '').trim().toLowerCase();
        if (!proto) {
            proto = String(this.config.port_tcp) === '1883' ? 'mqtt' : 'mqtts';
        }

        const isWs = proto === 'ws' || proto === 'wss';
        const port = isWs
            ? (this.config.port_ws || (proto === 'wss' ? '8884' : '8000'))
            : (this.config.port_tcp || (proto === 'mqtt' ? '1883' : '8883'));

        const url = isWs
            ? `${proto}://${host}:${port}${this.config.path || ''}`
            : `${proto}://${host}:${port}`;

        const clientId = `iot_collector_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        console.log(`[Collector] Menghubungkan ke broker MQTT: ${url}`);
        this.statusState = 'connecting';
        this.emit('statusChange', this.statusState);

        this.client = mqtt.connect(url, {
            clientId,
            username: this.config.username || undefined,
            password: this.config.password || undefined,
            clean: true,
            reconnectPeriod: 5000,
            connectTimeout: 30000
        });

        this.client.on('connect', () => {
            this.connected = true;
            this.statusState = 'connected';
            this.lastError = null;
            console.log('[Collector] Terhubung ke broker HiveMQ! Berlangganan topik esp32/# ...');
            this.emit('statusChange', this.statusState);

            const topics = [
                'esp32/+/data',
                'esp32/+/status',
                'esp32/+/heartbeat',
                'esp32/+/control'
            ];

            this.client.subscribe(topics, { qos: 1 }, (err) => {
                if (err) {
                    console.error('[Collector] Gagal subscribe:', err.message);
                } else {
                    console.log('[Collector] Aktif merekam data 24/7 ke SQLite.');
                }
            });
        });

        this.client.on('reconnect', () => {
            this.statusState = 'connecting';
            console.log('[Collector] Menghubungkan ulang ke broker MQTT...');
            this.emit('statusChange', this.statusState);
        });

        this.client.on('close', () => {
            this.connected = false;
            this.statusState = 'disconnected';
            this.emit('statusChange', this.statusState);
        });

        this.client.on('error', (err) => {
            this.lastError = err.message;
            console.error('[Collector] Error MQTT:', err.message);
        });

        this.client.on('message', (topic, message) => {
            this.handleMessage(topic, message);
        });

        // Cek perangkat offline setiap 15 detik
        this.offlineTimer = setInterval(() => {
            try {
                this.db.markOfflineDevices(60000);
            } catch (err) {
                console.error('[Collector] Gagal cek status offline:', err.message);
            }
        }, 15000);
    }

    /**
     * Memproses pesan masuk dari ESP32 maupun Dashboard Browser
     */
    handleMessage(topic, rawMessage) {
        try {
            const parts = topic.split('/');
            if (parts.length < 3) return;

            const topicDeviceId = parts[1];
            const channel = parts[2];
            const payload = JSON.parse(rawMessage.toString());
            const deviceId = String(payload.device_id || topicDeviceId).trim();

            this.stats.messagesReceived++;
            this.stats.lastMessageAt = Date.now();

            if (channel === 'data') {
                const rawTemp = payload.water_temperature ?? payload.temperature;
                const tempInvalid = payload.temp_valid === false || rawTemp === null || rawTemp === undefined || Number(rawTemp) <= -50 || Number(rawTemp) > 85;
                const tempVal = tempInvalid ? null : Number(rawTemp);
                const turbVolt = Number(payload.turbidity_voltage ?? payload.turbidity ?? 0);
                const normalized = {
                    device_id: deviceId,
                    temperature: tempVal,
                    humidity: Number(payload.humidity ?? 0),
                    tds: Number(payload.tds ?? 0),
                    ph: Number(payload.ph ?? 0),
                    turbidity: turbVolt,
                    turbidity_ntu: payload.turbidity_ntu ?? null,
                    relay1: payload.relay1 ? 1 : 0,
                    relay2: payload.relay2 ? 1 : 0,
                    buzzer_muted: payload.buzzer_muted ? 1 : 0,
                    uptime: payload.uptime_sec ?? payload.uptime
                };
                const res = this.db.insertSensorData(
                    normalized,
                    this.historyIntervalSec,
                    this.historyMaxRows,
                    false
                );
                if (res.saved) {
                    this.stats.rowsSaved++;
                }
                this.emit('mqttMessage', { type: 'sensorData', device_id: deviceId, payload });
            } else if (channel === 'status') {
                const isOnline = payload.status !== 'offline';
                this.db.upsertDeviceStatus(deviceId, {
                    ip: payload.ip,
                    rssi: payload.rssi,
                    uptime: payload.uptime,
                    is_online: isOnline
                });
                this.db.insertActivityLog(
                    deviceId,
                    isOnline
                        ? `Perangkat Online (IP: ${payload.ip || '-'}, RSSI: ${payload.rssi ?? '-'} dBm)`
                        : 'Perangkat Offline'
                );
                this.emit('mqttMessage', { type: 'deviceStatus', device_id: deviceId, payload });
            } else if (channel === 'heartbeat') {
                this.db.upsertDeviceStatus(deviceId, {
                    uptime: payload.uptime,
                    is_online: true
                });
                this.emit('mqttMessage', { type: 'heartbeat', device_id: deviceId, payload });
            } else if (channel === 'control') {
                const action = String(payload.action || '').toUpperCase();
                let label = `${action} ${payload.state ? 'ON' : 'OFF'}`;
                if (payload.action === 'buzzer') {
                    label = `Buzzer di-${payload.state ? 'aktifkan' : 'mute'}`;
                } else if (payload.action === 'relay1' || payload.action === 'relay2') {
                    const num = payload.action.replace('relay', '');
                    label = `Relay ${num} di-${payload.state ? 'nyalakan' : 'matikan'}`;
                }
                this.db.insertActivityLog(deviceId, label);
            }
        } catch (err) {
            console.error('[Collector] Gagal memproses pesan topik', topic, ':', err.message);
        }
    }

    /**
     * Mengirim perintah kontrol ke ESP32 melalui koneksi MQTT server
     */
    publishControl(deviceId, action, state) {
        const validActions = ['relay1', 'relay2', 'buzzer'];
        if (!validActions.includes(action) || typeof state !== 'boolean') {
            return { ok: false, error: 'Parameter action atau state tidak valid.' };
        }
        if (!this.client || !this.connected) {
            return { ok: false, error: 'Collector belum terhubung ke broker MQTT.' };
        }

        const targetId = String(deviceId || '').trim();
        if (!targetId) {
            return { ok: false, error: 'device_id wajib diisi.' };
        }

        const topic = `esp32/${targetId}/control`;
        const message = JSON.stringify({ action, state });
        this.client.publish(topic, message, { qos: 1 }, (err) => {
            if (err) {
                console.error('[Collector] Gagal publish kontrol:', err.message);
            } else {
                console.log(`[Collector] Kontrol terkirim ke ${topic}: ${message}`);
            }
        });
        return { ok: true };
    }

    getStatus() {
        return {
            connected: this.connected,
            statusState: this.statusState,
            lastError: this.lastError,
            ...this.stats
        };
    }

    stop() {
        if (this.offlineTimer) clearInterval(this.offlineTimer);
        if (this.client) this.client.end(true);
    }
}

module.exports = MqttCollector;

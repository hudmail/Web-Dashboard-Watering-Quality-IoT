/**
 * MQTT Client untuk Dashboard IoT Kualitas Air
 * 
 * Mendukung dua mode koneksi:
 * 1. Mode 'relay' (default saat berjalan di server Node.js):
 *    Menggunakan Server-Sent Events (/api/stream) dan POST /api/control
 *    melalui koneksi MQTT aktif milik Collector Server (port 1883/8883),
 *    sehingga browser tetap terhubung meski broker tidak membuka port WebSocket.
 * 2. Mode 'direct' (atau saat dibuka tanpa backend Node.js):
 *    Browser terhubung langsung ke broker HiveMQ via WebSocket (ws/wss)
 *    menggunakan library mqtt.js dari CDN.
 */

'use strict';

class MQTTClient {
    constructor(config) {
        if (!config) {
            throw new Error('Konfigurasi MQTT tidak ditemukan. Pastikan window.MQTT_CONFIG sudah di-set.');
        }

        this.host = config.host;
        this.port = config.port_ws;
        this.path = config.path !== undefined ? config.path : '/mqtt';
        this.protocol = config.protocol || 'wss';
        this.connectionMode = config.connection_mode || 'relay';
        this.username = config.username;
        this.password = config.password;
        this.deviceId = config.device_id;

        this.client = null;
        this.eventSource = null;
        this.useRelay = Boolean(window.HAS_BACKEND_DB) && this.connectionMode !== 'direct';
        this.connected = false;
        this.callbacks = {};
    }

    /**
     * Memulai koneksi MQTT (otomatis memilih mode relay SSE atau direct WebSocket)
     */
    connect() {
        if (this.useRelay) {
            this.connectViaRelay();
        } else {
            this.connectDirect();
        }
    }

    /**
     * Koneksi melalui Server Node.js Relay (/api/stream)
     */
    connectViaRelay() {
        if (this.eventSource) {
            this.eventSource.close();
        }

        console.log('[MQTT] Terhubung via Server Relay (/api/stream)');
        this.emit('reconnecting');

        const es = new EventSource('/api/stream');
        this.eventSource = es;

        es.addEventListener('mqttStatus', (evt) => {
            try {
                const { status } = JSON.parse(evt.data);
                if (status === 'connected') {
                    const wasConnected = this.connected;
                    this.connected = true;
                    if (!wasConnected) this.emit('connected');
                } else if (status === 'connecting') {
                    this.connected = false;
                    this.emit('reconnecting');
                } else {
                    const wasConnected = this.connected;
                    this.connected = false;
                    if (wasConnected) this.emit('disconnected');
                }
            } catch (err) {
                console.error('[MQTT Relay] Gagal parse status:', err.message);
            }
        });

        es.addEventListener('mqttMessage', (evt) => {
            try {
                const msg = JSON.parse(evt.data);
                if (msg.device_id === this.deviceId && msg.type) {
                    this.emit(msg.type, msg.payload);
                }
            } catch (err) {
                console.error('[MQTT Relay] Gagal parse pesan:', err.message);
            }
        });

        es.onerror = () => {
            if (this.connected) {
                this.connected = false;
                this.emit('disconnected');
            } else {
                this.emit('reconnecting');
            }
        };
    }

    /**
     * Koneksi langsung dari browser ke broker HiveMQ via WebSocket (ws/wss)
     */
    connectDirect() {
        const url = `${this.protocol}://${this.host}:${this.port}${this.path}`;
        const clientId = 'dashboard_' + Date.now() + '_' + Math.random().toString(36).substring(2, 10);

        const options = {
            clientId: clientId,
            username: this.username,
            password: this.password,
            clean: true,
            reconnectPeriod: 5000,
            connectTimeout: 30000
        };

        this.client = mqtt.connect(url, options);

        this.client.on('connect', () => {
            this.connected = true;
            console.log('[MQTT] Berhasil terhubung ke broker:', url);
            this.emit('connected');
            this.subscribe();
        });

        this.client.on('reconnect', () => {
            console.log('[MQTT] Mencoba menyambung ulang ke broker...');
            this.emit('reconnecting');
        });

        this.client.on('close', () => {
            this.connected = false;
            console.log('[MQTT] Koneksi ke broker terputus.');
            this.emit('disconnected');
        });

        this.client.on('error', (err) => {
            console.error('[MQTT] Terjadi kesalahan:', err.message);
            this.emit('error', err);
        });

        this.client.on('message', (topic, message) => {
            this.parseMessage(topic, message);
        });
    }

    subscribe() {
        if (this.useRelay || !this.client) return;

        const topics = [
            `esp32/${this.deviceId}/data`,
            `esp32/${this.deviceId}/status`,
            `esp32/${this.deviceId}/heartbeat`
        ];

        topics.forEach((topic) => {
            this.client.subscribe(topic, { qos: 1 }, (err) => {
                if (err) {
                    console.error(`[MQTT] Gagal subscribe ke topik: ${topic}`, err.message);
                } else {
                    console.log(`[MQTT] Berhasil subscribe ke topik: ${topic}`);
                }
            });
        });
    }

    unsubscribe() {
        if (this.useRelay || !this.client) return;
        this.client.unsubscribe([
            `esp32/${this.deviceId}/data`,
            `esp32/${this.deviceId}/status`,
            `esp32/${this.deviceId}/heartbeat`
        ]);
    }

    parseMessage(topic, message) {
        try {
            const parsed = JSON.parse(message.toString());
            if (topic.indexOf('/data') !== -1) {
                this.emit('sensorData', parsed);
            } else if (topic.indexOf('/status') !== -1) {
                this.emit('deviceStatus', parsed);
            } else if (topic.indexOf('/heartbeat') !== -1) {
                this.emit('heartbeat', parsed);
            }
        } catch (err) {
            console.error('[MQTT] Gagal memproses pesan dari topik:', topic, '| Error:', err.message);
        }
    }

    /**
     * Mengirim perintah kontrol ke ESP32
     */
    publishControl(action, state) {
        const aksiValid = ['relay1', 'relay2', 'buzzer'];
        if (aksiValid.indexOf(action) === -1) {
            console.error('[MQTT] Aksi tidak valid:', action);
            return false;
        }
        if (typeof state !== 'boolean') {
            console.error('[MQTT] State harus bertipe boolean (true/false).');
            return false;
        }
        if (!this.connected) {
            console.error('[MQTT] Tidak bisa mengirim perintah. Belum terhubung ke broker.');
            return false;
        }

        if (this.useRelay) {
            fetch('/api/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    device_id: this.deviceId,
                    action: action,
                    state: state
                })
            })
            .then(res => res.json())
            .then(data => {
                if (!data.ok) console.error('[MQTT Relay] Gagal kirim kontrol:', data.error);
            })
            .catch(err => console.error('[MQTT Relay] Error kontrol:', err.message));
            return true;
        }

        if (!this.client) return false;
        const topic = `esp32/${this.deviceId}/control`;
        const message = JSON.stringify({ action: action, state: state });

        this.client.publish(topic, message, { qos: 1 }, (err) => {
            if (err) {
                console.error('[MQTT] Gagal mengirim perintah kontrol:', err.message);
            } else {
                console.log(`[MQTT] Perintah kontrol terkirim - Aksi: ${action}, State: ${state}`);
            }
        });

        return true;
    }

    on(event, callback) {
        this.callbacks[event] = this.callbacks[event] || [];
        this.callbacks[event].push(callback);
    }

    emit(event, data) {
        const listeners = this.callbacks[event];
        if (listeners && listeners.length > 0) {
            listeners.forEach(function (callback) {
                try {
                    callback(data);
                } catch (err) {
                    console.error(`[MQTT] Error pada callback event '${event}':`, err.message);
                }
            });
        }
    }

    disconnect() {
        if (this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
        }
        if (this.client) {
            this.client.end();
        }
        this.connected = false;
    }

    isConnected() {
        return this.connected;
    }
}

window.MQTTClient = MQTTClient;

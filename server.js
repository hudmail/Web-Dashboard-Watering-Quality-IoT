/**
 * ============================================================
 * Server Utama IoT Water Quality Dashboard (Node.js + SQLite)
 * ============================================================
 * Menyajikan:
 * 1. Halaman web statis (index.html, history.html, assets/*)
 * 2. Konfigurasi dinamis (/config.js) dengan dukungan ENV override
 * 3. REST API (/api/*) yang membaca & menulis ke SQLite
 * 4. Background MQTT Collector agar data tetap terekam 24/7
 *    meskipun seluruh tab browser ditutup.
 * ============================================================
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Muat variabel dari file .env jika tersedia (tidak menimpa ENV sistem/Docker)
const envFilePath = path.join(__dirname, '.env');
if (fs.existsSync(envFilePath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFilePath);
}

const express = require('express');
const IoTDatabase = require('./db');
const MqttCollector = require('./mqtt-collector');
const TelegramBot = require('./telegram-bot');

/**
 * Mem-parsing daftar perangkat dari ENV `DEVICES`
 * Mendukung format JSON array atau `id1:Nama 1,id2:Nama 2`.
 */
function parseDevicesEnv(raw) {
    if (!raw || !raw.trim()) return null;
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        } catch (err) {
            console.error('[Config] Format JSON DEVICES di .env tidak valid:', err.message);
        }
    }
    const items = trimmed
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => {
            const idx = part.indexOf(':');
            if (idx === -1) return { device_id: part, name: part };
            const id = part.slice(0, idx).trim();
            const name = part.slice(idx + 1).trim();
            return { device_id: id, name: name || id };
        })
        .filter(d => d.device_id);
    return items.length > 0 ? items : null;
}

/**
 * Memuat konfigurasi dari `config.js` secara aman dan menggabungkan
 * dengan environment variable jika tersedia (berguna untuk Docker/VPS).
 */
function loadAppConfig() {
    const configFile = path.join(__dirname, 'config.js');
    const sandbox = { window: {} };

    if (fs.existsSync(configFile)) {
        try {
            const rawCode = fs.readFileSync(configFile, 'utf8');
            vm.runInNewContext(rawCode, sandbox);
        } catch (err) {
            console.error('[Config] Gagal membaca config.js:', err.message);
        }
    }

    const baseMqtt = sandbox.window.MQTT_CONFIG || {};
    const portTcp = process.env.MQTT_TCP_PORT || baseMqtt.port_tcp || '8883';
    const mqttConfig = {
        host: process.env.MQTT_HOST || baseMqtt.host || 'xxxxxxxx.s1.eu.hivemq.cloud',
        port_ws: process.env.MQTT_WS_PORT || baseMqtt.port_ws || '8884',
        port_tcp: String(portTcp),
        collector_protocol: process.env.MQTT_COLLECTOR_PROTOCOL || baseMqtt.collector_protocol || '',
        connection_mode: process.env.MQTT_CONNECTION_MODE || baseMqtt.connection_mode || 'relay',
        path: process.env.MQTT_PATH !== undefined ? process.env.MQTT_PATH : (baseMqtt.path ?? '/mqtt'),
        protocol: process.env.MQTT_PROTOCOL || baseMqtt.protocol || 'wss',
        username: process.env.MQTT_USER !== undefined ? process.env.MQTT_USER : (baseMqtt.username || ''),
        password: process.env.MQTT_PASS !== undefined ? process.env.MQTT_PASS : (baseMqtt.password || ''),
        device_id: process.env.DEVICE_ID || baseMqtt.device_id || 'esp32-001'
    };

    const devices = parseDevicesEnv(process.env.DEVICES)
        || (Array.isArray(sandbox.window.DEVICES) && sandbox.window.DEVICES.length > 0
            ? sandbox.window.DEVICES
            : [{ device_id: mqttConfig.device_id, name: 'ESP32 Sensor Utama' }]);

    const historyIntervalSec = Number(process.env.HISTORY_INTERVAL_SEC || sandbox.window.HISTORY_INTERVAL_SEC || 60);
    const historyMaxRows = Number(process.env.HISTORY_MAX_ROWS || sandbox.window.HISTORY_MAX_ROWS || 10000);

    return { mqttConfig, devices, historyIntervalSec, historyMaxRows };
}

const config = loadAppConfig();
const PORT = Number(process.env.PORT || 8080);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'iot_dashboard.db');

// Inisialisasi SQLite Database & seed perangkat awal
const db = new IoTDatabase(DB_PATH);
db.seedDevices(config.devices);

// Jalankan MQTT Collector di background (24/7)
const collector = new MqttCollector({
    mqttConfig: config.mqttConfig,
    db,
    historyIntervalSec: config.historyIntervalSec,
    historyMaxRows: config.historyMaxRows
});
collector.start();

// Jalankan Bot Telegram (opsional jika TELEGRAM_BOT_TOKEN diisi di .env)
const telegramBot = new TelegramBot({
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    allowedChatIds: (process.env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(','),
    alertEnabled: String(process.env.TELEGRAM_ALERT_ENABLED || 'true').toLowerCase() !== 'false',
    defaultDeviceId: config.mqttConfig.device_id,
    db,
    collector
});
telegramBot.start();

// Inisialisasi Express HTTP Server
const app = express();
app.use(express.json({ limit: '256kb' }));

// Sajikan /config.js (konfigurasi aktif dari .env / ENV Docker / config.js)
app.get('/config.js', (req, res) => {
    const isDirect = config.mqttConfig.connection_mode === 'direct';
    const jsConfig = {
        host: config.mqttConfig.host,
        port_ws: config.mqttConfig.port_ws,
        path: config.mqttConfig.path,
        protocol: config.mqttConfig.protocol,
        connection_mode: config.mqttConfig.connection_mode,
        username: isDirect ? config.mqttConfig.username : '',
        password: isDirect ? config.mqttConfig.password : '',
        device_id: config.mqttConfig.device_id
    };

    const body = [
        '// Konfigurasi aktif (otomatis disajikan oleh server.js)',
        `window.MQTT_CONFIG = ${JSON.stringify(jsConfig, null, 2)};`,
        `window.DEVICES = ${JSON.stringify(config.devices, null, 2)};`,
        `window.HISTORY_INTERVAL_SEC = ${config.historyIntervalSec};`,
        `window.HISTORY_MAX_ROWS = ${config.historyMaxRows};`,
        `window.HAS_BACKEND_DB = true;`
    ].join('\n');

    res.type('application/javascript').send(body);
});

// ============================================================
// API ENDPOINTS DATABASE
// ============================================================

// 1. Cek kesehatan server, database, dan status collector MQTT
app.get('/api/health', (req, res) => {
    res.json({
        ok: true,
        database: 'sqlite',
        db_path: DB_PATH,
        collector: collector.getStatus(),
        telegram: telegramBot.getStatus()
    });
});

// 2. Daftar seluruh perangkat terdaftar
app.get('/api/devices', (req, res) => {
    try {
        res.json({ ok: true, devices: db.getDevices() });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 3. Data terbaru & titik grafik terakhir saat halaman dashboard pertama dibuka
app.get('/api/latest', (req, res) => {
    try {
        const deviceId = String(req.query.device_id || config.mqttConfig.device_id).trim();
        const limit = Number(req.query.limit || 25);
        const result = db.getLatest(deviceId, limit);
        const logs = db.getLogs(deviceId, 50);
        res.json({ ok: true, ...result, logs });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 4. Riwayat data sensor (filter tanggal, statistik, paginasi, atau ekspor CSV)
app.get('/api/history', (req, res) => {
    try {
        const deviceId = String(req.query.device_id || config.mqttConfig.device_id).trim();
        const startMs = Number(req.query.start_ms) || (Date.now() - 7 * 86400000);
        const endMs = Number(req.query.end_ms) || Date.now();
        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 25);
        const all = req.query.all === 'true' || req.query.all === '1';

        const result = db.getHistory({ deviceId, startMs, endMs, page, limit, all });
        res.json({ ok: true, ...result });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 5. Hapus riwayat data sensor
app.delete('/api/history', (req, res) => {
    try {
        const deviceId = req.query.device_id ? String(req.query.device_id).trim() : null;
        const deleted = db.clearHistory(deviceId);
        res.json({ ok: true, deleted });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 6. Simpan data sensor manual dari browser (cadangan bila collector tidak aktif)
app.post('/api/sensor', (req, res) => {
    try {
        const payload = req.body || {};
        if (!payload.device_id) {
            return res.status(400).json({ ok: false, error: 'device_id wajib diisi' });
        }
        const saved = db.insertSensorData(
            payload,
            config.historyIntervalSec,
            config.historyMaxRows,
            false
        );
        res.json({ ok: true, ...saved });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 7. Ambil log aktivitas perangkat
app.get('/api/logs', (req, res) => {
    try {
        const deviceId = String(req.query.device_id || config.mqttConfig.device_id).trim();
        const limit = Number(req.query.limit || 50);
        res.json({ ok: true, logs: db.getLogs(deviceId, limit) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 8. Simpan log aktivitas (fallback bila browser mengirim log manual)
app.post('/api/logs', (req, res) => {
    try {
        const { device_id, activity } = req.body || {};
        if (!device_id || !activity) {
            return res.status(400).json({ ok: false, error: 'device_id dan activity wajib diisi' });
        }
        const entry = db.insertActivityLog(device_id, activity);
        res.json({ ok: true, entry });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// 9. Stream real-time MQTT ke browser via Server-Sent Events (SSE)
app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const sendEvent = (event, data) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Kirim status koneksi MQTT collector saat ini segera setelah browser terhubung
    sendEvent('mqttStatus', { status: collector.getStatus().statusState });

    const onStatus = (status) => sendEvent('mqttStatus', { status });
    const onMessage = (msg) => sendEvent('mqttMessage', msg);

    collector.on('statusChange', onStatus);
    collector.on('mqttMessage', onMessage);

    // Keep-alive agar koneksi SSE tidak diputus proxy/browser saat idle
    const keepAlive = setInterval(() => {
        res.write(': keepalive\n\n');
    }, 25000);

    req.on('close', () => {
        clearInterval(keepAlive);
        collector.off('statusChange', onStatus);
        collector.off('mqttMessage', onMessage);
    });
});

// 10. Kirim perintah kontrol ke ESP32 melalui koneksi MQTT Collector server
app.post('/api/control', (req, res) => {
    const { device_id, action, state } = req.body || {};
    const targetDevice = device_id || config.mqttConfig.device_id;
    const result = collector.publishControl(targetDevice, action, state);
    if (!result.ok) {
        return res.status(400).json(result);
    }
    res.json(result);
});

// Sajikan file statis frontend (kecuali file sensitif backend/database)
const BLOCKED_FILES = new Set(['/server.js', '/db.js', '/mqtt-collector.js', '/telegram-bot.js', '/package.json', '/package-lock.json', '/Dockerfile', '/docker-compose.yml', '/.env', '/.env.example', '/.gitignore']);
app.use((req, res, next) => {
    if (BLOCKED_FILES.has(req.path) || req.path.startsWith('/data/')) {
        return res.status(404).send('Not Found');
    }
    next();
});
app.use(express.static(__dirname, { index: 'index.html' }));

const server = app.listen(PORT, () => {
    console.log('=======================================================');
    console.log(`  IoT Water Quality Dashboard berjalan di:`);
    console.log(`  http://localhost:${PORT}`);
    console.log(`  Database SQLite : ${DB_PATH}`);
    console.log('=======================================================');
});

// Graceful shutdown
function shutdown() {
    console.log('\n[Server] Menutup server dan koneksi SQLite...');
    telegramBot.stop();
    collector.stop();
    server.close(() => {
        db.close();
        process.exit(0);
    });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

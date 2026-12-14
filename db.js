/**
 * ============================================================
 * Database Manager (SQLite) - IoT Water Quality Dashboard
 * ============================================================
 * Menggunakan modul bawaan Node.js `node:sqlite` (DatabaseSync).
 * Menyimpan data perangkat, riwayat pembacaan sensor, dan log
 * aktivitas secara persisten di file `data/iot_dashboard.db`.
 * ============================================================
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Kurva kalibrasi Turbidity Volt -> NTU (sinkron dengan firmware/include/config.h)
const TURB_CAL_V = [4.20, 4.10, 4.00, 3.50, 3.00, 2.50];
const TURB_CAL_NTU = [0.0, 356.0, 690.0, 2020.0, 2790.0, 3000.0];

function voltageToNtu(sensorVolt) {
    const v = Number(sensorVolt);
    if (!Number.isFinite(v)) return null;
    if (v >= TURB_CAL_V[0]) return TURB_CAL_NTU[0];
    if (v <= TURB_CAL_V[TURB_CAL_V.length - 1]) return TURB_CAL_NTU[TURB_CAL_NTU.length - 1];
    for (let i = 1; i < TURB_CAL_V.length; i++) {
        if (v >= TURB_CAL_V[i]) {
            const frac = (v - TURB_CAL_V[i]) / (TURB_CAL_V[i - 1] - TURB_CAL_V[i]);
            return Number((TURB_CAL_NTU[i] + frac * (TURB_CAL_NTU[i - 1] - TURB_CAL_NTU[i])).toFixed(1));
        }
    }
    return TURB_CAL_NTU[TURB_CAL_NTU.length - 1];
}

function normalizeRowNtu(row) {
    if (!row) return row;
    if (row.turbidity_ntu === null || row.turbidity_ntu === undefined) {
        row.turbidity_ntu = row.turbidity !== null && row.turbidity !== undefined
            ? voltageToNtu(row.turbidity)
            : null;
    }
    if (row.temperature !== null && row.temperature !== undefined && (row.temperature <= -50 || row.temperature > 85)) {
        row.temperature = null;
    }
    return row;
}

class IoTDatabase {
    /**
     * @param {string} dbPath Lokasi file SQLite
     */
    constructor(dbPath) {
        const resolvedPath = path.resolve(dbPath);
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

        this.db = new DatabaseSync(resolvedPath);
        this.dbPath = resolvedPath;

        // Optimasi SQLite untuk baca/tulis bersamaan (WAL mode)
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
        `);

        this.initSchema();
        this.prepareStatements();
    }

    /**
     * Membuat skema tabel & indeks jika belum ada
     */
    initSchema() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS devices (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id   TEXT UNIQUE NOT NULL,
                device_name TEXT NOT NULL,
                location    TEXT DEFAULT '',
                last_ip     TEXT DEFAULT NULL,
                last_rssi   INTEGER DEFAULT NULL,
                last_uptime INTEGER DEFAULT NULL,
                last_seen   INTEGER DEFAULT NULL,
                is_online   INTEGER DEFAULT 0,
                created_at  INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sensor_data (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id    TEXT NOT NULL,
                temperature  REAL,
                humidity     REAL,
                tds          REAL,
                ph           REAL,
                turbidity    REAL,
                turbidity_ntu REAL,
                relay1       INTEGER DEFAULT 0,
                relay2       INTEGER DEFAULT 0,
                buzzer_muted INTEGER DEFAULT 0,
                created_at   INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS activity_logs (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id  TEXT NOT NULL,
                activity   TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_sensor_device_time
                ON sensor_data (device_id, created_at DESC);

            CREATE INDEX IF NOT EXISTS idx_logs_device_time
                ON activity_logs (device_id, created_at DESC);
        `);

        // Migrasi database lama: tambah kolom turbidity_ntu bila belum ada
        const cols = this.db.prepare(`PRAGMA table_info(sensor_data)`).all();
        if (!cols.some(c => c.name === 'turbidity_ntu')) {
            this.db.exec(`ALTER TABLE sensor_data ADD COLUMN turbidity_ntu REAL`);
        }
    }

    /**
     * Menyiapkan prepared statements untuk keamanan dan performa
     */
    prepareStatements() {
        this.stmts = {
            seedDevice: this.db.prepare(`
                INSERT INTO devices (device_id, device_name, location, created_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(device_id) DO UPDATE SET
                    device_name = excluded.device_name
            `),
            ensureDevice: this.db.prepare(`
                INSERT OR IGNORE INTO devices (device_id, device_name, created_at)
                VALUES (?, ?, ?)
            `),
            updateDeviceMeta: this.db.prepare(`
                UPDATE devices
                SET last_ip     = COALESCE(?, last_ip),
                    last_rssi   = COALESCE(?, last_rssi),
                    last_uptime = COALESCE(?, last_uptime),
                    last_seen   = ?,
                    is_online   = ?
                WHERE device_id = ?
            `),
            getDevice: this.db.prepare(`SELECT * FROM devices WHERE device_id = ?`),
            getAllDevices: this.db.prepare(`SELECT * FROM devices ORDER BY id ASC`),
            getLatestSensor: this.db.prepare(`
                SELECT * FROM sensor_data
                WHERE device_id = ?
                ORDER BY created_at DESC
                LIMIT 1
            `),
            getRecentChart: this.db.prepare(`
                SELECT * FROM sensor_data
                WHERE device_id = ?
                ORDER BY created_at DESC
                LIMIT ?
            `),
            insertSensor: this.db.prepare(`
                INSERT INTO sensor_data (
                    device_id, temperature, humidity, tds, ph, turbidity, turbidity_ntu,
                    relay1, relay2, buzzer_muted, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `),
            countSensorRows: this.db.prepare(`SELECT COUNT(*) AS total FROM sensor_data`),
            pruneSensorRows: this.db.prepare(`
                DELETE FROM sensor_data
                WHERE id IN (
                    SELECT id FROM sensor_data
                    ORDER BY created_at ASC
                    LIMIT ?
                )
            `),
            insertLog: this.db.prepare(`
                INSERT INTO activity_logs (device_id, activity, created_at)
                VALUES (?, ?, ?)
            `),
            getLogs: this.db.prepare(`
                SELECT id, device_id, activity, created_at
                FROM activity_logs
                WHERE device_id = ?
                ORDER BY created_at DESC
                LIMIT ?
            `),
            countLogs: this.db.prepare(`SELECT COUNT(*) AS total FROM activity_logs`),
            pruneLogs: this.db.prepare(`
                DELETE FROM activity_logs
                WHERE id IN (
                    SELECT id FROM activity_logs
                    ORDER BY created_at ASC
                    LIMIT ?
                )
            `),
            markOffline: this.db.prepare(`
                UPDATE devices
                SET is_online = 0
                WHERE is_online = 1 AND last_seen IS NOT NULL AND last_seen < ?
            `)
        };
    }

    /**
     * Daftarkan daftar perangkat awal dari config.js
     */
    seedDevices(devices = []) {
        const now = Date.now();
        for (const d of devices) {
            if (!d || !d.device_id) continue;
            this.stmts.seedDevice.run(
                String(d.device_id).trim(),
                String(d.name || d.device_id).trim(),
                String(d.location || ''),
                now
            );
        }
    }

    /**
     * Memastikan perangkat tercatat & memperbarui status koneksi/metadata
     */
    upsertDeviceStatus(deviceId, info = {}) {
        const now = Date.now();
        const id = String(deviceId).trim();
        this.stmts.ensureDevice.run(id, id, now);

        const isOnline = info.is_online !== undefined ? (info.is_online ? 1 : 0) : 1;
        this.stmts.updateDeviceMeta.run(
            info.ip ?? null,
            info.rssi !== undefined ? Number(info.rssi) : null,
            info.uptime !== undefined ? Number(info.uptime) : null,
            now,
            isOnline,
            id
        );
    }

    /**
     * Menyimpan data sensor dengan throttling interval & deteksi perubahan relay.
     * Tetap menyimpan langsung jika status relay berubah agar riwayat kontrol akurat.
     */
    insertSensorData(payload, intervalSec = 60, maxRows = 10000, forceSave = false) {
        const now = Date.now();
        const deviceId = String(payload.device_id || '').trim();
        if (!deviceId) return { saved: false, reason: 'device_id kosong' };

        this.stmts.ensureDevice.run(deviceId, deviceId, now);
        this.stmts.updateDeviceMeta.run(
            null,
            null,
            payload.uptime !== undefined ? Number(payload.uptime) : null,
            now,
            1,
            deviceId
        );

        const relay1 = payload.relay1 ? 1 : 0;
        const relay2 = payload.relay2 ? 1 : 0;
        const buzzerMuted = payload.buzzer_muted ? 1 : 0;

        if (!forceSave) {
            const latest = this.stmts.getLatestSensor.get(deviceId);
            if (latest) {
                const elapsedMs = now - Number(latest.created_at);
                const relayChanged = latest.relay1 !== relay1 || latest.relay2 !== relay2 || latest.buzzer_muted !== buzzerMuted;
                if (!relayChanged && elapsedMs < intervalSec * 1000) {
                    return { saved: false, reason: 'throttled' };
                }
            }
        }

        const tempDbVal = (payload.temperature === null || payload.temperature === undefined || Number(payload.temperature) <= -50 || Number(payload.temperature) > 85)
            ? null
            : Number(payload.temperature);
        const turbVolt = Number(payload.turbidity ?? 0);
        const turbNtu = (payload.turbidity_ntu === null || payload.turbidity_ntu === undefined)
            ? voltageToNtu(turbVolt)
            : Number(payload.turbidity_ntu);
        const result = this.stmts.insertSensor.run(
            deviceId,
            tempDbVal,
            Number(payload.humidity ?? 0),
            Number(payload.tds ?? 0),
            Number(payload.ph ?? 0),
            turbVolt,
            turbNtu,
            relay1,
            relay2,
            buzzerMuted,
            now
        );

        // Terapkan batas jumlah baris (retensi otomatis)
        if (maxRows > 0) {
            const rowCount = Number(this.stmts.countSensorRows.get().total);
            if (rowCount > maxRows) {
                this.stmts.pruneSensorRows.run(rowCount - maxRows);
            }
        }

        return { saved: true, id: Number(result.lastInsertRowid), created_at: now };
    }

    /**
     * Menyimpan log aktivitas ke database (maks 2000 log terakhir)
     */
    insertActivityLog(deviceId, activity) {
        const now = Date.now();
        const id = String(deviceId).trim();
        const text = String(activity).trim();
        if (!id || !text) return null;

        this.stmts.ensureDevice.run(id, id, now);
        const res = this.stmts.insertLog.run(id, text, now);

        const logCount = Number(this.stmts.countLogs.get().total);
        if (logCount > 2000) {
            this.stmts.pruneLogs.run(logCount - 2000);
        }

        return { id: Number(res.lastInsertRowid), device_id: id, activity: text, created_at: now };
    }

    /**
     * Mengambil semua perangkat
     */
    getDevices() {
        return this.stmts.getAllDevices.all();
    }

    /**
     * Mengambil data sensor terbaru & titik grafik terakhir untuk dashboard
     */
    getLatest(deviceId, chartLimit = 25) {
        const id = String(deviceId).trim();
        const device = this.stmts.getDevice.get(id) || null;
        const recentDesc = this.stmts.getRecentChart.all(id, Math.min(Math.max(1, chartLimit), 200));
        const history = recentDesc.reverse().map(normalizeRowNtu); // Urut kronologis lama -> baru untuk grafik
        const latest = history.length > 0 ? history[history.length - 1] : null;
        return { device, latest, history };
    }

    /**
     * Mengambil riwayat sensor berdasarkan filter tanggal & paginasi
     */
    getHistory({ deviceId, startMs, endMs, page = 1, limit = 25, all = false }) {
        const id = String(deviceId).trim();
        const safePage = Math.max(1, Number(page) || 1);
        const safeLimit = Math.min(Math.max(1, Number(limit) || 25), 500);
        const offset = (safePage - 1) * safeLimit;

        const statsStmt = this.db.prepare(`
            SELECT
                COUNT(*) AS total,
                AVG(CASE WHEN temperature > -50 AND temperature <= 85 THEN temperature END) AS avg_temp,
                AVG(humidity) AS avg_hum,
                AVG(tds) AS avg_tds,
                AVG(ph) AS avg_ph,
                AVG(turbidity) AS avg_turb,
                AVG(turbidity_ntu) AS avg_ntu
            FROM sensor_data
            WHERE device_id = ? AND created_at >= ? AND created_at <= ?
        `);
        const statsRow = statsStmt.get(id, startMs, endMs);
        const total = Number(statsRow.total || 0);
        const totalPages = Math.max(1, Math.ceil(total / safeLimit));

        let data;
        if (all) {
            // Batasi maksimal 10.000 baris saat ekspor CSV agar memori aman
            const allStmt = this.db.prepare(`
                SELECT * FROM sensor_data
                WHERE device_id = ? AND created_at >= ? AND created_at <= ?
                ORDER BY created_at DESC
                LIMIT 10000
            `);
            data = allStmt.all(id, startMs, endMs).map(normalizeRowNtu);
        } else {
            const pageStmt = this.db.prepare(`
                SELECT * FROM sensor_data
                WHERE device_id = ? AND created_at >= ? AND created_at <= ?
                ORDER BY created_at DESC
                LIMIT ? OFFSET ?
            `);
            data = pageStmt.all(id, startMs, endMs, safePage > totalPages ? 0 : safeLimit, offset).map(normalizeRowNtu);
        }

        const avgNtuVal = (statsRow.avg_ntu !== null && statsRow.avg_ntu !== undefined)
            ? Number(Number(statsRow.avg_ntu).toFixed(1))
            : (statsRow.avg_turb !== null && statsRow.avg_turb !== undefined ? voltageToNtu(statsRow.avg_turb) : null);

        return {
            data,
            stats: {
                total,
                avg_temp: Number((statsRow.avg_temp || 0).toFixed(1)),
                avg_hum: Number((statsRow.avg_hum || 0).toFixed(1)),
                avg_tds: Number((statsRow.avg_tds || 0).toFixed(1)),
                avg_ph: Number((statsRow.avg_ph || 0).toFixed(2)),
                avg_turb: Number((statsRow.avg_turb || 0).toFixed(2)),
                avg_ntu: avgNtuVal
            },
            total,
            page: safePage,
            total_pages: totalPages
        };
    }

    /**
     * Mengambil log aktivitas terbaru
     */
    getLogs(deviceId, limit = 50) {
        return this.stmts.getLogs.all(String(deviceId).trim(), Math.min(Math.max(1, limit), 200));
    }

    /**
     * Menghapus riwayat data sensor (per device atau seluruhnya)
     */
    clearHistory(deviceId = null) {
        if (deviceId) {
            const stmt = this.db.prepare(`DELETE FROM sensor_data WHERE device_id = ?`);
            return stmt.run(String(deviceId).trim()).changes;
        }
        return this.db.prepare(`DELETE FROM sensor_data`).run().changes;
    }

    /**
     * Menandai perangkat offline jika tidak mengirim data melewati batas timeout
     */
    markOfflineDevices(timeoutMs = 60000) {
        return this.stmts.markOffline.run(Date.now() - timeoutMs).changes;
    }

    close() {
        this.db.close();
    }
}

module.exports = IoTDatabase;

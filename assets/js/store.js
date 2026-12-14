/**
 * ============================================================
 * HistoryStore — Penyimpanan Riwayat Data Sensor
 * ============================================================
 * Mode Utama (Server Node.js + SQLite):
 *   Membaca & menulis ke REST API `/api/*` sehingga data tetap
 *   aman dan terekam 24/7 meskipun seluruh browser ditutup.
 *
 * Mode Fallback (Static Server tanpa Node.js):
 *   Otomatis beralih ke `localStorage` browser bila backend tidak ada.
 * ============================================================
 */
'use strict';

window.HistoryStore = (function () {
    const KEY = 'iot_history_v1';
    const intervalMs = () => (window.HISTORY_INTERVAL_SEC || 60) * 1000;
    const maxRows = () => window.HISTORY_MAX_ROWS || 10000;
    const lastClientPost = {};

    function hasBackend() {
        return Boolean(window.HAS_BACKEND_DB);
    }

    function loadLocal() {
        try {
            return JSON.parse(localStorage.getItem(KEY)) || [];
        } catch (e) {
            return [];
        }
    }

    function saveLocal(rows) {
        try {
            localStorage.setItem(KEY, JSON.stringify(rows));
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * Simpan sampel sensor. Jika backend Node.js aktif, pengiriman ke
     * /api/sensor hanya dilakukan sebagai cadangan (collector server sudah
     * merekam langsung via MQTT 24/7 dan melakukan deduplikasi interval).
     */
    function add(p) {
        const now = Date.now();
        const deviceId = String(p.device_id || '');
        if (!deviceId) return false;

        if (hasBackend()) {
            const last = lastClientPost[deviceId] || 0;
            if (now - last < intervalMs()) return false;
            lastClientPost[deviceId] = now;

            fetch('/api/sensor', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(p)
            }).catch(() => {});
            return true;
        }

        // Fallback localStorage (jika dijalankan tanpa server Node.js)
        const rows = loadLocal();
        for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i][1] === deviceId) {
                if (now - rows[i][0] < intervalMs()) return false;
                break;
            }
        }
        rows.push([
            now,
            deviceId,
            p.temperature,
            p.humidity,
            p.tds,
            p.ph,
            p.turbidity,
            p.relay1 ? 1 : 0,
            p.relay2 ? 1 : 0,
            p.turbidity_ntu ?? null
        ]);
        while (rows.length > maxRows()) rows.shift();
        if (!saveLocal(rows)) {
            rows.splice(0, Math.ceil(rows.length * 0.2));
            saveLocal(rows);
        }
        return true;
    }

    /**
     * Ambil data terbaru, 25 titik grafik, dan log aktivitas dari SQLite
     */
    async function getLatest(deviceId, limit = 25) {
        if (!hasBackend()) return null;
        try {
            const res = await fetch(`/api/latest?device_id=${encodeURIComponent(deviceId)}&limit=${limit}`);
            if (!res.ok) return null;
            return await res.json();
        } catch (e) {
            return null;
        }
    }

    /**
     * Ambil daftar device beserta status online/offline dari SQLite
     */
    async function getDevices() {
        if (!hasBackend()) return null;
        try {
            const res = await fetch('/api/devices');
            if (!res.ok) return null;
            return await res.json();
        } catch (e) {
            return null;
        }
    }

    /**
     * Query riwayat untuk history.html (SQLite utama, localStorage fallback)
     */
    async function queryAsync(deviceId, startMs, endMs, page = 1, limit = 25, all = false) {
        if (hasBackend()) {
            try {
                const qs = new URLSearchParams({
                    device_id: deviceId,
                    start_ms: String(startMs),
                    end_ms: String(endMs),
                    page: String(page),
                    limit: String(limit),
                    all: all ? '1' : '0'
                });
                const res = await fetch(`/api/history?${qs.toString()}`);
                if (res.ok) {
                    const json = await res.json();
                    if (json.ok) {
                        return { source: 'sqlite', ...json };
                    }
                }
            } catch (e) {
                console.warn('[Store] Gagal menghubungi API SQLite, beralih ke localStorage.');
            }
        }

        // Fallback localStorage
        const filtered = loadLocal()
            .filter(r => r[1] === deviceId && r[0] >= startMs && r[0] <= endMs)
            .reverse()
            .map(r => ({
                created_at: r[0],
                device_id: r[1],
                temperature: r[2] === null ? null : Number(r[2]),
                humidity: Number(r[3]),
                tds: Number(r[4]),
                ph: Number(r[5]),
                turbidity: Number(r[6]),
                relay1: Number(r[7]),
                relay2: Number(r[8]),
                turbidity_ntu: r[9] !== undefined && r[9] !== null ? Number(r[9]) : null
            }));

        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const avg = (key) => total ? filtered.reduce((acc, row) => acc + (Number(row[key]) || 0), 0) / total : 0;

        const data = all ? filtered : filtered.slice((page - 1) * limit, page * limit);
        const ntuRows = filtered.filter(r => r.turbidity_ntu !== null);
        const avgNtu = ntuRows.length ? Number((ntuRows.reduce((a, r) => a + r.turbidity_ntu, 0) / ntuRows.length).toFixed(1)) : null;

        return {
            source: 'localStorage',
            data,
            stats: {
                total,
                avg_temp: Number(avg('temperature').toFixed(1)),
                avg_hum: Number(avg('humidity').toFixed(1)),
                avg_tds: Number(avg('tds').toFixed(1)),
                avg_ph: Number(avg('ph').toFixed(2)),
                avg_turb: Number(avg('turbidity').toFixed(2)),
                avg_ntu: avgNtu
            },
            total,
            page,
            total_pages: totalPages
        };
    }

    /**
     * Hapus riwayat dari SQLite dan localStorage
     */
    async function clearAsync(deviceId = null) {
        localStorage.removeItem(KEY);
        if (hasBackend()) {
            const url = deviceId
                ? `/api/history?device_id=${encodeURIComponent(deviceId)}`
                : '/api/history';
            await fetch(url, { method: 'DELETE' });
        }
    }

    return {
        add,
        getLatest,
        getDevices,
        queryAsync,
        clearAsync,
        clear: () => localStorage.removeItem(KEY),
        load: loadLocal
    };
})();

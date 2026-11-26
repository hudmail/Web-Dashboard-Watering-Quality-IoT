/**
 * ============================================================
 * Dashboard Logic - Water Quality Monitoring (4 Sensor)
 * ============================================================
 * Sensor:
 * 1. pH Air (0 - 14)
 * 2. TDS (ppm)
 * 3. Kekeruhan / Turbidity (Volt)
 * 4. Suhu Air DS18B20 (°C)
 * Kontrol: Buzzer (AKTIF / MUTE)
 * ============================================================
 */

'use strict';

(function () {
    const MAX_PTS = 30;
    const hist = { ph: [], tds: [], turb: [], temp: [] };

    let mqttClient = null;
    let isMuted = false;
    let lastMessageTime = 0;
    let isDeviceOnline = false;

    const canvas = document.getElementById('trendCanvas');
    const ctx = canvas ? canvas.getContext('2d') : null;
    const sel = document.getElementById('metricSelect');

    document.addEventListener('DOMContentLoaded', () => {
        initTheme();
        initDevices();
        if (sel) sel.addEventListener('change', drawChart);
        drawChart();

        const initialId = (window.MQTT_CONFIG && window.MQTT_CONFIG.device_id) || 'esp32-001';
        loadInitialDataFromDB(initialId);
        initMQTT();
        startHeartbeatMonitor();
    });

    function initTheme() {
        const saved = localStorage.getItem('theme') || 'dark';
        document.documentElement.setAttribute('data-theme', saved);
        const btn = document.getElementById('themeToggle');
        if (btn) btn.textContent = saved === 'light' ? '🌙' : '☀️';
    }

    window.toggleTheme = function () {
        const current = document.documentElement.getAttribute('data-theme') || 'dark';
        const next = current === 'light' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', next);
        localStorage.setItem('theme', next);
        const btn = document.getElementById('themeToggle');
        if (btn) btn.textContent = next === 'light' ? '🌙' : '☀️';
        drawChart();
    };

    function initDevices() {
        const list = window.DEVICES || [];
        const defaultId = (window.MQTT_CONFIG && window.MQTT_CONFIG.device_id) || (list[0] && list[0].device_id) || 'esp32-001';
        const active = list.find(d => d.device_id === defaultId) || list[0];

        if (active) {
            setText('deviceName', active.name || active.device_id);
            setText('deviceId', active.device_id);
            if (window.MQTT_CONFIG) window.MQTT_CONFIG.device_id = active.device_id;
        }

        if (list.length > 1) {
            const selectEl = document.getElementById('deviceSelect');
            const wrapper = document.getElementById('deviceSelector');
            if (selectEl && wrapper) {
                list.forEach(d => selectEl.add(new Option(d.name || d.device_id, d.device_id)));
                selectEl.value = active ? active.device_id : defaultId;
                wrapper.style.display = 'flex';
                selectEl.addEventListener('change', () => onDeviceSwitch(selectEl.value));
            }
        }
    }

    function setText(id, val) {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    }

    function showToast(message, type = 'info', duration = 3500) {
        const container = document.getElementById('toastContainer');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        toast.textContent = message;
        container.appendChild(toast);
        setTimeout(() => {
            if (toast.parentNode) toast.remove();
        }, duration);
    }

    function drawChart() {
        if (!canvas || !ctx || !sel) return;
        const key = sel.value;
        const legendEl = document.getElementById('chartLegend');
        if (legendEl) legendEl.style.display = key === 'all' ? 'flex' : 'none';

        const w = canvas.width;
        const h = canvas.height;
        const pad = 28;

        const isLight = document.documentElement.getAttribute('data-theme') === 'light';
        const gridColor = isLight ? '#e2e8f0' : '#1e293b';
        const labelColor = isLight ? '#64748b' : '#94a3b8';
        const singleLineColor = isLight ? '#0284c7' : '#38bdf8';

        ctx.clearRect(0, 0, w, h);

        ctx.strokeStyle = gridColor;
        ctx.lineWidth = 1;
        for (let i = 0; i <= 4; i++) {
            const y = pad + (i * (h - 2 * pad)) / 4;
            ctx.beginPath();
            ctx.moveTo(pad, y);
            ctx.lineTo(w - 10, y);
            ctx.stroke();
        }

        if (key === 'all') {
            const series = [
                { key: 'ph', color: '#8b5cf6' },
                { key: 'tds', color: '#10b981' },
                { key: 'turb', color: '#f59e0b' },
                { key: 'temp', color: '#ef4444' }
            ];
            let hasAny = false;
            series.forEach(s => {
                const data = hist[s.key] || [];
                if (data.length < 2) return;
                hasAny = true;
                let minV = Math.min(...data);
                let maxV = Math.max(...data);
                if (maxV - minV < 0.5) {
                    minV -= 0.5;
                    maxV += 0.5;
                }
                ctx.strokeStyle = s.color;
                ctx.lineWidth = 2.2;
                ctx.beginPath();
                data.forEach((v, i) => {
                    const x = pad + (i * (w - pad - 14)) / (MAX_PTS - 1);
                    const y = h - pad - ((v - minV) / (maxV - minV)) * (h - 2 * pad);
                    if (i === 0) ctx.moveTo(x, y);
                    else ctx.lineTo(x, y);
                });
                ctx.stroke();
            });
            if (hasAny) {
                ctx.fillStyle = labelColor;
                ctx.font = '11px sans-serif';
                ctx.fillText('Max', 4, pad + 4);
                ctx.fillText('Min', 4, h - pad + 4);
            }
            return;
        }

        const data = hist[key] || [];
        if (data.length < 2) return;

        let minV = Math.min(...data);
        let maxV = Math.max(...data);
        if (maxV - minV < 0.5) {
            minV -= 0.5;
            maxV += 0.5;
        }

        ctx.fillStyle = labelColor;
        ctx.font = '12px sans-serif';
        ctx.fillText(maxV.toFixed(1), 4, pad + 4);
        ctx.fillText(minV.toFixed(1), 4, h - pad + 4);

        ctx.strokeStyle = singleLineColor;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        data.forEach((v, i) => {
            const x = pad + (i * (w - pad - 14)) / (MAX_PTS - 1);
            const y = h - pad - ((v - minV) / (maxV - minV)) * (h - 2 * pad);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();
    }

    function computeStatus(ph, tds) {
        if (ph < 6.0 || ph > 8.5 || tds > 500) return 'ALERT';
        if ((ph >= 6.0 && ph < 6.5) || (ph > 8.0 && ph <= 8.5) || (tds >= 300 && tds <= 500)) return 'WARNING';
        return 'NORMAL';
    }

    function applySensorPayload(d, pushHistory = true) {
        const ph = Number(d.ph ?? 0);
        const tds = Number(d.tds ?? 0);
        const turb = Number(d.turbidity_voltage ?? d.turbidity ?? 0);
        const rawTemp = d.water_temperature ?? d.temperature;
        const tempValid = d.temp_valid !== false && rawTemp !== null && rawTemp !== undefined;
        const temp = Number(rawTemp ?? 0);

        setText('ph', ph.toFixed(2));
        setText('tds', tds.toFixed(0));
        setText('turb', turb.toFixed(2));
        setText('temp', tempValid ? temp.toFixed(1) : 'ERR');

        const badge = document.getElementById('statusBadge');
        if (badge) {
            const st = (d.status && ['NORMAL', 'WARNING', 'ALERT'].includes(String(d.status).toUpperCase()))
                ? String(d.status).toUpperCase()
                : computeStatus(ph, tds);
            badge.textContent = st;
            badge.className = 'badge ' + st;
        }

        const uptimeVal = d.uptime_sec ?? d.uptime;
        if (uptimeVal !== undefined && uptimeVal !== null) {
            setText('uptime', `${Number(uptimeVal)}s`);
        }

        const timeVal = d.created_at ? new Date(Number(d.created_at)) : new Date();
        setText('lastUpd', timeVal.toLocaleTimeString('id-ID'));

        if (d.buzzer_muted !== undefined) {
            updateBuzzerUI(Boolean(d.buzzer_muted));
        }

        if (pushHistory) {
            hist.ph.push(ph);
            hist.tds.push(tds);
            hist.turb.push(turb);
            if (tempValid) hist.temp.push(temp);

            Object.keys(hist).forEach(k => {
                if (hist[k].length > MAX_PTS) hist[k].shift();
            });
            drawChart();
        }
    }

    function updateBuzzerUI(muted) {
        isMuted = muted;
        const btn = document.getElementById('muteBtn');
        if (!btn) return;
        btn.textContent = isMuted ? 'Buzzer: MUTE' : 'Buzzer: AKTIF';
        btn.className = isMuted ? 'btn-mute muted' : 'btn-mute';
    }

    function setDeviceOnlineStatus(online) {
        isDeviceOnline = online;
        const dot = document.getElementById('deviceStatusDot');
        const txt = document.getElementById('deviceStatusText');
        if (dot) dot.classList.toggle('online', online);
        if (txt) {
            txt.textContent = online ? 'Online' : 'Offline';
            txt.style.color = online ? 'var(--ok)' : 'var(--alert)';
        }
    }

    async function loadInitialDataFromDB(deviceId) {
        if (!window.HistoryStore || !window.HistoryStore.getLatest) return;
        const result = await window.HistoryStore.getLatest(deviceId, MAX_PTS);
        if (!result || !result.ok) return;

        if (result.device && result.device.last_seen) {
            lastMessageTime = Number(result.device.last_seen);
            const fresh = (Date.now() - lastMessageTime) <= 60000 && Boolean(result.device.is_online);
            setDeviceOnlineStatus(fresh);
            if (result.device.last_uptime !== null) {
                setText('uptime', `${Number(result.device.last_uptime)}s`);
            }
        }

        if (Array.isArray(result.history) && result.history.length > 0) {
            hist.ph.length = 0;
            hist.tds.length = 0;
            hist.turb.length = 0;
            hist.temp.length = 0;
            result.history.forEach(row => {
                hist.ph.push(Number(row.ph ?? 0));
                hist.tds.push(Number(row.tds ?? 0));
                hist.turb.push(Number(row.turbidity ?? 0));
                if (row.temperature !== null && row.temperature !== undefined) {
                    hist.temp.push(Number(row.temperature));
                }
            });
            drawChart();
        }

        if (result.latest) {
            applySensorPayload(result.latest, false);
        }
    }

    function initMQTT() {
        if (!window.MQTT_CONFIG) return;
        try {
            mqttClient = new MQTTClient(window.MQTT_CONFIG);

            mqttClient.on('connected', () => {
                setText('mqttStat', 'TERHUBUNG');
                const el = document.getElementById('mqttStat');
                if (el) el.style.color = 'var(--ok)';
                showToast('Terhubung ke broker MQTT', 'success');
            });

            mqttClient.on('reconnecting', () => {
                setText('mqttStat', 'MENGHUBUNGKAN...');
                const el = document.getElementById('mqttStat');
                if (el) el.style.color = 'var(--warn)';
            });

            mqttClient.on('disconnected', () => {
                setText('mqttStat', 'TERPUTUS');
                const el = document.getElementById('mqttStat');
                if (el) el.style.color = 'var(--alert)';
                showToast('Koneksi MQTT terputus', 'danger');
            });

            mqttClient.on('sensorData', (data) => {
                lastMessageTime = Date.now();
                setDeviceOnlineStatus(true);
                applySensorPayload(data, true);

                if (window.HistoryStore) {
                    window.HistoryStore.add({
                        device_id: data.device_id || window.MQTT_CONFIG.device_id,
                        temperature: data.temp_valid === false ? null : (data.water_temperature ?? data.temperature ?? 0),
                        humidity: 0,
                        tds: data.tds ?? 0,
                        ph: data.ph ?? 0,
                        turbidity: data.turbidity_voltage ?? data.turbidity ?? 0,
                        relay1: 0,
                        relay2: 0,
                        buzzer_muted: data.buzzer_muted ? 1 : 0
                    });
                }
            });

            mqttClient.on('deviceStatus', (data) => {
                lastMessageTime = Date.now();
                setDeviceOnlineStatus(data.status !== 'offline');
                const up = data.uptime_sec ?? data.uptime;
                if (up !== undefined) setText('uptime', `${Number(up)}s`);
            });

            mqttClient.on('heartbeat', (data) => {
                lastMessageTime = Date.now();
                setDeviceOnlineStatus(true);
                const up = data.uptime_sec ?? data.uptime;
                if (up !== undefined) setText('uptime', `${Number(up)}s`);
            });

            mqttClient.connect();
        } catch (err) {
            console.error('[Dashboard] Gagal memulai MQTT:', err.message);
        }
    }

    function startHeartbeatMonitor() {
        setInterval(() => {
            if (!lastMessageTime) return;
            if (Date.now() - lastMessageTime > 60000 && isDeviceOnline) {
                setDeviceOnlineStatus(false);
                showToast('Perangkat ESP32 terdeteksi Offline', 'warning');
            }
        }, 10000);
    }

    function onDeviceSwitch(newDeviceId) {
        if (!mqttClient) return;
        mqttClient.unsubscribe();
        mqttClient.deviceId = newDeviceId;
        window.MQTT_CONFIG.device_id = newDeviceId;
        mqttClient.subscribe();

        setDeviceOnlineStatus(false);
        lastMessageTime = 0;

        hist.ph.length = 0;
        hist.tds.length = 0;
        hist.turb.length = 0;
        hist.temp.length = 0;
        drawChart();

        setText('ph', '--');
        setText('tds', '--');
        setText('turb', '--');
        setText('temp', '--');
        setText('uptime', '0s');
        setText('lastUpd', '--');

        const matched = (window.DEVICES || []).find(d => d.device_id === newDeviceId);
        setText('deviceName', matched ? (matched.name || newDeviceId) : newDeviceId);
        setText('deviceId', newDeviceId);

        loadInitialDataFromDB(newDeviceId);
    }

    window.toggleBuzzer = function () {
        if (!mqttClient || !mqttClient.isConnected()) {
            showToast('MQTT belum terhubung', 'danger');
            return;
        }
        // Jika saat ini mute -> kirim state=true (AKTIF), jika aktif -> kirim state=false (MUTE)
        const nextActive = isMuted;
        const ok = mqttClient.publishControl('buzzer', nextActive);
        if (ok) {
            updateBuzzerUI(!nextActive);
            showToast(nextActive ? 'Buzzer diaktifkan' : 'Buzzer di-mute', 'info');
        }
    };
})();

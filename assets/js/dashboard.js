/**
 * ============================================================
 * Dashboard Logic - Water Quality Monitoring (4 Sensor)
 * ============================================================
 * Sensor:
 * 1. pH Air (0 - 14)
 * 2. TDS (ppm)
 * 3. Kekeruhan / Turbidity (NTU + tegangan V)
 * 4. Suhu Air DS18B20 (°C)
 * Kontrol: Buzzer (AKTIF / MUTE)
 * ============================================================
 */

'use strict';

(function () {
    const MAX_PTS = 30;
    const hist = { labels: [], ph: [], tds: [], ntu: [], turb: [], temp: [] };

    // Kurva kalibrasi Turbidity Volt -> NTU (sinkron dengan firmware/include/config.h)
    const TURB_CAL_V = [4.20, 4.10, 4.00, 3.50, 3.00, 2.50];
    const TURB_CAL_NTU = [0.0, 356.0, 690.0, 2020.0, 2790.0, 3000.0];

    let mqttClient = null;
    let isMuted = false;
    let lastMessageTime = 0;
    let isDeviceOnline = false;
    let hoverIdx = -1;

    const canvas = document.getElementById('trendCanvas');
    const ctx = canvas ? canvas.getContext('2d') : null;
    const sel = document.getElementById('metricSelect');
    const tooltipEl = document.getElementById('chartTooltip');

    document.addEventListener('DOMContentLoaded', () => {
        initTheme();
        initDevices();
        if (sel) sel.addEventListener('change', () => { hoverIdx = -1; drawChart(); });
        bindChartInteraction();
        window.addEventListener('resize', drawChart);
        drawChart();

        const initialId = (window.MQTT_CONFIG && window.MQTT_CONFIG.device_id) || 'esp32-001';
        loadInitialDataFromDB(initialId);
        initMQTT();
        startHeartbeatMonitor();
    });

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

    function getChartGeometry() {
        const w = canvas ? (canvas.clientWidth || 800) : 800;
        const h = canvas ? (canvas.clientHeight || 220) : 220;
        return { w, h, padL: 48, padR: 16, padT: 16, padB: 26 };
    }

    function bindChartInteraction() {
        if (!canvas) return;
        canvas.addEventListener('mousemove', (evt) => {
            const n = hist.labels.length;
            if (n < 1) return;
            const rect = canvas.getBoundingClientRect();
            const { w, padL, padR } = getChartGeometry();
            const mx = evt.clientX - rect.left;
            const plotW = Math.max(w - padL - padR, 1);
            const rel = Math.min(Math.max((mx - padL) / plotW, 0), 1);
            hoverIdx = n === 1 ? 0 : Math.round(rel * (n - 1));
            drawChart();
            showChartTooltip(evt.clientX - rect.left, evt.clientY - rect.top);
        });
        canvas.addEventListener('mouseleave', () => {
            hoverIdx = -1;
            if (tooltipEl) tooltipEl.style.display = 'none';
            drawChart();
        });
    }

    function showChartTooltip(x, y) {
        if (!tooltipEl || hoverIdx < 0 || hoverIdx >= hist.labels.length) return;
        const i = hoverIdx;
        const fmtN = (v, dec) => (v === null || v === undefined || !Number.isFinite(v)) ? 'ERR' : Number(v).toFixed(dec);
        tooltipEl.innerHTML =
            `<strong>${hist.labels[i]}</strong><br>` +
            `<span style="color:#8b5cf6">●</span> pH: <b>${fmtN(hist.ph[i], 2)}</b><br>` +
            `<span style="color:#10b981">●</span> TDS: <b>${fmtN(hist.tds[i], 0)} ppm</b><br>` +
            `<span style="color:#f59e0b">●</span> Turbidity: <b>${fmtN(hist.ntu[i], 1)} NTU</b> (${fmtN(hist.turb[i], 2)} V)<br>` +
            `<span style="color:#ef4444">●</span> Suhu: <b>${hist.temp[i] === null ? 'ERR' : fmtN(hist.temp[i], 1) + ' °C'}</b>`;

        tooltipEl.style.display = 'block';
        const cw = canvas.clientWidth || 800;
        const tw = tooltipEl.offsetWidth || 170;
        const left = (x + 14 + tw > cw) ? Math.max(8, x - tw - 14) : (x + 14);
        const top = Math.max(8, Math.min(y - 10, (canvas.clientHeight || 220) - (tooltipEl.offsetHeight || 90) - 6));
        tooltipEl.style.left = `${left}px`;
        tooltipEl.style.top = `${top}px`;
    }

    function drawSeriesLine(data, minV, maxV, color, lineWidth, geom, fillAlpha = 0) {
        const { w, h, padL, padR, padT, padB } = geom;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;
        const n = data.length;
        const span = Math.max(maxV - minV, 0.001);

        const coords = [];
        for (let i = 0; i < n; i++) {
            const val = data[i];
            if (val === null || val === undefined || !Number.isFinite(val)) {
                coords.push(null);
                continue;
            }
            const x = n === 1 ? padL + plotW / 2 : padL + (i * plotW) / (n - 1);
            const clamped = Math.min(Math.max(val, minV), maxV);
            const y = padT + plotH - ((clamped - minV) / span) * plotH;
            coords.push({ x, y });
        }

        // Isi area lembut jika diminta (mode single metric)
        if (fillAlpha > 0) {
            const valid = coords.filter(Boolean);
            if (valid.length >= 2) {
                ctx.save();
                ctx.fillStyle = color;
                ctx.globalAlpha = fillAlpha;
                ctx.beginPath();
                ctx.moveTo(valid[0].x, padT + plotH);
                valid.forEach(p => ctx.lineTo(p.x, p.y));
                ctx.lineTo(valid[valid.length - 1].x, padT + plotH);
                ctx.closePath();
                ctx.fill();
                ctx.restore();
            }
        }

        // Garis kurva
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        let started = false;
        coords.forEach(p => {
            if (!p) { started = false; return; }
            if (!started) { ctx.moveTo(p.x, p.y); started = true; }
            else ctx.lineTo(p.x, p.y);
        });
        ctx.stroke();

        // Titik sampel kecil agar titik tunggal maupun datar tetap terlihat
        ctx.fillStyle = color;
        coords.forEach((p, idx) => {
            if (!p) return;
            const r = (idx === hoverIdx) ? 5 : (n <= 15 ? 3 : 2);
            ctx.beginPath();
            ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
            ctx.fill();
        });
    }

    function drawChart() {
        if (!canvas || !ctx || !sel) return;
        const key = sel.value;
        const legendEl = document.getElementById('chartLegend');
        if (legendEl) legendEl.style.display = key === 'all' ? 'flex' : 'none';

        const geom = getChartGeometry();
        const { w, h, padL, padR, padT, padB } = geom;
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.round(w * dpr);
        const targetH = Math.round(h * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const isLight = document.documentElement.getAttribute('data-theme') === 'light';
        const gridColor = isLight ? '#e2e8f0' : '#1e293b';
        const labelColor = isLight ? '#64748b' : '#94a3b8';
        const singleLineColor = isLight ? '#0284c7' : '#38bdf8';

        ctx.clearRect(0, 0, w, h);

        const plotW = w - padL - padR;
        const plotH = h - padT - padB;

        // Grid horizontal 4 segmen
        ctx.strokeStyle = gridColor;
        ctx.lineWidth = 1;
        for (let i = 0; i <= 4; i++) {
            const y = padT + (i * plotH) / 4;
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(w - padR, y);
            ctx.stroke();
        }

        const n = hist.labels.length;
        if (n === 0) {
            ctx.fillStyle = labelColor;
            ctx.font = '12px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('Menunggu data sensor masuk...', padL + plotW / 2, padT + plotH / 2 + 4);
            ctx.textAlign = 'left';
            return;
        }

        // Label waktu di sumbu X (maks 5 titik merata)
        ctx.fillStyle = labelColor;
        ctx.font = '11px system-ui, sans-serif';
        const tickCount = Math.min(5, n);
        for (let t = 0; t < tickCount; t++) {
            const idx = tickCount === 1 ? 0 : Math.round((t * (n - 1)) / (tickCount - 1));
            const x = n === 1 ? padL + plotW / 2 : padL + (idx * plotW) / (n - 1);
            ctx.textAlign = t === 0 ? 'left' : (t === tickCount - 1 ? 'right' : 'center');
            ctx.fillText(hist.labels[idx], x, h - 8);
        }
        ctx.textAlign = 'left';

        // Crosshair hover
        if (hoverIdx >= 0 && hoverIdx < n) {
            const hx = n === 1 ? padL + plotW / 2 : padL + (hoverIdx * plotW) / (n - 1);
            ctx.save();
            ctx.strokeStyle = labelColor;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(hx, padT);
            ctx.lineTo(hx, padT + plotH);
            ctx.stroke();
            ctx.restore();
        }

        if (key === 'all') {
            // Skala domain terkalibrasi (0-100%) agar nilai konstan tidak bertumpuk di garis tengah
            const maxTds = Math.max(1000, ...hist.tds.filter(Number.isFinite));
            const maxNtu = Math.max(3000, ...hist.ntu.filter(Number.isFinite));
            const series = [
                { data: hist.ph, min: 0, max: 14, color: '#8b5cf6' },
                { data: hist.tds, min: 0, max: maxTds, color: '#10b981' },
                { data: hist.ntu, min: 0, max: maxNtu, color: '#f59e0b' },
                { data: hist.temp, min: 0, max: 50, color: '#ef4444' }
            ];
            series.forEach(s => drawSeriesLine(s.data, s.min, s.max, s.color, 2.2, geom, 0));

            ctx.fillStyle = labelColor;
            ctx.font = '11px system-ui, sans-serif';
            ctx.textAlign = 'right';
            ctx.fillText('100%', padL - 6, padT + 4);
            ctx.fillText('50%', padL - 6, padT + plotH / 2 + 4);
            ctx.fillText('0%', padL - 6, padT + plotH + 4);
            ctx.textAlign = 'left';
            return;
        }

        const raw = hist[key] || [];
        const validNums = raw.filter(v => v !== null && v !== undefined && Number.isFinite(v));
        if (validNums.length === 0) {
            ctx.fillStyle = labelColor;
            ctx.font = '12px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('Belum ada data valid untuk sensor ini', padL + plotW / 2, padT + plotH / 2 + 4);
            ctx.textAlign = 'left';
            return;
        }

        let minV = Math.min(...validNums);
        let maxV = Math.max(...validNums);
        if (maxV - minV < 0.5) {
            minV -= 0.5;
            maxV += 0.5;
        } else {
            const padRange = (maxV - minV) * 0.1;
            minV -= padRange;
            maxV += padRange;
        }
        const decimals = (key === 'tds') ? 0 : (key === 'ph' || key === 'turb' ? 2 : 1);

        ctx.fillStyle = labelColor;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(maxV.toFixed(decimals), padL - 6, padT + 4);
        ctx.fillText(((minV + maxV) / 2).toFixed(decimals), padL - 6, padT + plotH / 2 + 4);
        ctx.fillText(minV.toFixed(decimals), padL - 6, padT + plotH + 4);
        ctx.textAlign = 'left';

        const metricColor = ({ ph: '#8b5cf6', tds: '#10b981', ntu: '#f59e0b', temp: '#ef4444', turb: singleLineColor })[key] || singleLineColor;
        drawSeriesLine(raw, minV, maxV, metricColor, 2.5, geom, 0.12);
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
        const hasNtu = d.turbidity_ntu !== undefined && d.turbidity_ntu !== null && Number.isFinite(Number(d.turbidity_ntu));
        const ntu = hasNtu ? Number(d.turbidity_ntu) : voltageToNtu(turb);

        const rawTemp = d.water_temperature ?? d.temperature;
        const tempValid = d.temp_valid !== false && rawTemp !== null && rawTemp !== undefined && Number(rawTemp) > -50 && Number(rawTemp) <= 85;
        const temp = tempValid ? Number(rawTemp) : null;

        setText('ph', ph.toFixed(2));
        setText('tds', tds.toFixed(0));
        setText('turb', turb.toFixed(2));
        setText('turbNtu', ntu !== null ? ntu.toFixed(1) : '--');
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
        const timeStr = timeVal.toLocaleTimeString('id-ID');
        setText('lastUpd', timeStr);

        if (d.buzzer_muted !== undefined) {
            updateBuzzerUI(Boolean(d.buzzer_muted));
        }

        if (pushHistory) {
            hist.labels.push(timeStr);
            hist.ph.push(ph);
            hist.tds.push(tds);
            hist.turb.push(turb);
            hist.ntu.push(ntu);
            hist.temp.push(temp);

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
            Object.keys(hist).forEach(k => { hist[k].length = 0; });
            result.history.forEach(row => {
                const tStr = new Date(Number(row.created_at)).toLocaleTimeString('id-ID');
                const turbV = Number(row.turbidity ?? 0);
                const ntuVal = (row.turbidity_ntu !== null && row.turbidity_ntu !== undefined)
                    ? Number(row.turbidity_ntu)
                    : voltageToNtu(turbV);
                const tValid = row.temperature !== null && row.temperature !== undefined && Number(row.temperature) > -50 && Number(row.temperature) <= 85;

                hist.labels.push(tStr);
                hist.ph.push(Number(row.ph ?? 0));
                hist.tds.push(Number(row.tds ?? 0));
                hist.turb.push(turbV);
                hist.ntu.push(ntuVal);
                hist.temp.push(tValid ? Number(row.temperature) : null);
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
                    const rawTemp = data.water_temperature ?? data.temperature;
                    const tempValid = data.temp_valid !== false && rawTemp !== null && rawTemp !== undefined && Number(rawTemp) > -50 && Number(rawTemp) <= 85;
                    const turbV = Number(data.turbidity_voltage ?? data.turbidity ?? 0);
                    const ntuVal = (data.turbidity_ntu !== undefined && data.turbidity_ntu !== null)
                        ? Number(data.turbidity_ntu)
                        : voltageToNtu(turbV);

                    window.HistoryStore.add({
                        device_id: data.device_id || window.MQTT_CONFIG.device_id,
                        temperature: tempValid ? Number(rawTemp) : null,
                        humidity: 0,
                        tds: data.tds ?? 0,
                        ph: data.ph ?? 0,
                        turbidity: turbV,
                        turbidity_ntu: ntuVal,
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

        Object.keys(hist).forEach(k => { hist[k].length = 0; });
        hoverIdx = -1;
        drawChart();

        setText('ph', '--');
        setText('tds', '--');
        setText('turb', '--');
        setText('turbNtu', '--');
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
        const nextActive = isMuted;
        const ok = mqttClient.publishControl('buzzer', nextActive);
        if (ok) {
            updateBuzzerUI(!nextActive);
            showToast(nextActive ? 'Buzzer diaktifkan' : 'Buzzer di-mute', 'info');
        }
    };
})();

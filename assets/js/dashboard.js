/**
 * ============================================================
 * Dashboard Logic & Chart Manager - IoT Water Quality
 * ============================================================
 * Mengelola grafik Chart.js, integrasi MQTT Client, pemuatan data
 * awal dari database SQLite, pembaruan sensor real-time, evaluasi
 * ambang batas kualitas air, dan pengiriman perintah kontrol.
 * ============================================================
 */

'use strict';

(function () {
    let mqttClient = null;
    let sensorChart = null;
    let lastMessageTime = 0;
    let isDeviceOnline = false;

    const MAX_CHART_POINTS = 25;
    const chartHistory = {
        labels: [],
        temperature: [],
        humidity: [],
        tds: [],
        ph: [],
        turbidity: []
    };

    document.addEventListener('DOMContentLoaded', () => {
        initChart();
        const initialDeviceId = (window.MQTT_CONFIG && window.MQTT_CONFIG.device_id) || 'esp32-001';
        loadInitialDataFromDB(initialDeviceId);
        initMQTT();
        startHeartbeatMonitor();
    });

    /**
     * Ambil warna teks & grid sesuai tema aktif
     */
    function getChartColors() {
        const isDark = document.body.getAttribute('data-theme') === 'dark';
        return {
            gridColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)',
            textColor: isDark ? '#94a3b8' : '#64748b'
        };
    }

    /**
     * Inisialisasi grafik Chart.js multi-sensor
     */
    function initChart() {
        const ctx = document.getElementById('sensorChart');
        if (!ctx) return;

        const { gridColor, textColor } = getChartColors();

        sensorChart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: chartHistory.labels,
                datasets: [
                    {
                        label: 'Suhu (°C)',
                        data: chartHistory.temperature,
                        borderColor: '#ef4444',
                        backgroundColor: 'rgba(239, 68, 68, 0.1)',
                        borderWidth: 2,
                        tension: 0.35,
                        pointRadius: 2,
                        yAxisID: 'y'
                    },
                    {
                        label: 'Kelembapan (%)',
                        data: chartHistory.humidity,
                        borderColor: '#0ea5e9',
                        backgroundColor: 'rgba(14, 165, 233, 0.1)',
                        borderWidth: 2,
                        tension: 0.35,
                        pointRadius: 2,
                        yAxisID: 'y'
                    },
                    {
                        label: 'TDS (ppm)',
                        data: chartHistory.tds,
                        borderColor: '#10b981',
                        backgroundColor: 'rgba(16, 185, 129, 0.1)',
                        borderWidth: 2,
                        tension: 0.35,
                        pointRadius: 2,
                        yAxisID: 'y1'
                    },
                    {
                        label: 'pH',
                        data: chartHistory.ph,
                        borderColor: '#8b5cf6',
                        backgroundColor: 'rgba(139, 92, 246, 0.1)',
                        borderWidth: 2,
                        tension: 0.35,
                        pointRadius: 2,
                        yAxisID: 'y'
                    },
                    {
                        label: 'Turbidity (NTU)',
                        data: chartHistory.turbidity,
                        borderColor: '#f59e0b',
                        backgroundColor: 'rgba(245, 158, 11, 0.1)',
                        borderWidth: 2,
                        tension: 0.35,
                        pointRadius: 2,
                        yAxisID: 'y'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: { duration: 400 },
                interaction: { mode: 'index', intersect: false },
                plugins: {
                    legend: {
                        position: 'top',
                        labels: {
                            color: textColor,
                            boxWidth: 14,
                            padding: 12,
                            font: { family: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto', size: 12 }
                        }
                    },
                    tooltip: { padding: 10, cornerRadius: 8 }
                },
                scales: {
                    x: {
                        grid: { color: gridColor },
                        ticks: { color: textColor, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 }
                    },
                    y: {
                        type: 'linear',
                        display: true,
                        position: 'left',
                        title: { display: true, text: 'Suhu, Kelembaban, pH, NTU', color: textColor },
                        grid: { color: gridColor },
                        ticks: { color: textColor }
                    },
                    y1: {
                        type: 'linear',
                        display: true,
                        position: 'right',
                        title: { display: true, text: 'TDS (ppm)', color: textColor },
                        grid: { drawOnChartArea: false },
                        ticks: { color: textColor }
                    }
                }
            }
        });
    }

    /**
     * Perbarui warna grafik saat tema diubah (tanpa reload halaman)
     */
    window.updateChartTheme = function () {
        if (!sensorChart) return;
        const { gridColor, textColor } = getChartColors();
        sensorChart.options.plugins.legend.labels.color = textColor;
        sensorChart.options.scales.x.grid.color = gridColor;
        sensorChart.options.scales.x.ticks.color = textColor;
        sensorChart.options.scales.y.grid.color = gridColor;
        sensorChart.options.scales.y.ticks.color = textColor;
        sensorChart.options.scales.y.title.color = textColor;
        sensorChart.options.scales.y1.ticks.color = textColor;
        sensorChart.options.scales.y1.title.color = textColor;
        sensorChart.update('none');
    };

    /**
     * Memuat data terakhir, grafik historis singkat, & log aktivitas dari SQLite
     * saat halaman baru dibuka agar dashboard tidak kosong menunggu pesan MQTT baru.
     */
    async function loadInitialDataFromDB(deviceId) {
        if (!window.HistoryStore || !window.HistoryStore.getLatest) return;

        const result = await window.HistoryStore.getLatest(deviceId, MAX_CHART_POINTS);
        if (!result || !result.ok) return;

        // Tampilkan metadata perangkat terakhir yang tersimpan di DB
        if (result.device) {
            const dev = result.device;
            const ipEl = document.getElementById('deviceIP');
            const rssiEl = document.getElementById('deviceRSSI');
            const uptimeEl = document.getElementById('deviceUptime');
            const lastEl = document.getElementById('deviceLastUpdate');

            if (ipEl && dev.last_ip) ipEl.textContent = dev.last_ip;
            if (rssiEl && dev.last_rssi !== null) rssiEl.textContent = dev.last_rssi + ' dBm';
            if (uptimeEl && dev.last_uptime !== null) uptimeEl.textContent = formatUptime(dev.last_uptime);
            if (lastEl && dev.last_seen) {
                lastEl.textContent = new Date(dev.last_seen).toLocaleTimeString('id-ID');
                lastMessageTime = Number(dev.last_seen);
                const stillFresh = (Date.now() - lastMessageTime) <= 60000 && Boolean(dev.is_online);
                setDeviceOnlineStatus(stillFresh);
            }
        }

        // Isi grafik dengan 25 titik terakhir dari SQLite
        if (Array.isArray(result.history) && result.history.length > 0) {
            clearChartBuffer();
            result.history.forEach(row => {
                const tStr = new Date(row.created_at).toLocaleTimeString('id-ID');
                pushDataToChart(
                    tStr,
                    Number(row.temperature ?? 0),
                    Number(row.humidity ?? 0),
                    Number(row.tds ?? 0),
                    Number(row.ph ?? 0),
                    Number(row.turbidity ?? 0),
                    false
                );
            });
            if (sensorChart) sensorChart.update('none');
        }

        // Tampilkan pembacaan sensor terakhir ke kartu
        if (result.latest) {
            renderSensorCards(result.latest);
            syncControlToggles(result.latest);
        }

        // Muat log aktivitas tersimpan dari SQLite
        if (Array.isArray(result.logs) && result.logs.length > 0 && typeof addActivityLog === 'function') {
            const logList = document.getElementById('activityLog');
            if (logList) logList.innerHTML = '';
            // Balik urutan karena addActivityLog melakukan prepend()
            result.logs.slice().reverse().forEach(item => {
                addActivityLog(item.activity, item.created_at);
            });
        }
    }

    /**
     * Inisialisasi klien MQTT dan event listeners
     */
    function initMQTT() {
        if (!window.MQTT_CONFIG) {
            console.error('[Dashboard] window.MQTT_CONFIG tidak ditemukan.');
            return;
        }

        try {
            mqttClient = new MQTTClient(window.MQTT_CONFIG);

            mqttClient.on('connected', () => {
                updateMqttStatusUI('connected');
                if (typeof showToast === 'function') {
                    showToast('Terhubung ke HiveMQ Broker', 'success');
                }
            });

            mqttClient.on('reconnecting', () => {
                updateMqttStatusUI('connecting');
            });

            mqttClient.on('disconnected', () => {
                updateMqttStatusUI('disconnected');
                if (typeof showToast === 'function') {
                    showToast('Koneksi MQTT terputus', 'danger');
                }
            });

            mqttClient.on('sensorData', handleSensorData);
            mqttClient.on('deviceStatus', handleDeviceStatus);
            mqttClient.on('heartbeat', handleHeartbeat);

            mqttClient.connect();
        } catch (e) {
            console.error('[Dashboard] Gagal memulai MQTT Client:', e);
        }
    }

    function updateMqttStatusUI(status) {
        if (typeof updateMqttStatus === 'function') {
            updateMqttStatus(status);
        }
    }

    function renderSensorCards(data) {
        const temp = parseFloat(data.temperature ?? 0);
        const hum = parseFloat(data.humidity ?? 0);
        const tds = parseFloat(data.tds ?? 0);
        const ph = parseFloat(data.ph ?? 0);
        const turb = parseFloat(data.turbidity ?? 0);

        if (typeof updateSensorCard === 'function') {
            updateSensorCard('Suhu', temp, evaluateThreshold('temp', temp), 1);
            updateSensorCard('Kelembapan', hum, evaluateThreshold('hum', hum), 1);
            updateSensorCard('TDS', tds, evaluateThreshold('tds', tds), 1);
            updateSensorCard('PH', ph, evaluateThreshold('ph', ph), 2);
            updateSensorCard('Turbidity', turb, evaluateThreshold('turb', turb), 2);
        }
    }

    /**
     * Memproses data sensor masuk dari MQTT
     */
    function handleSensorData(data) {
        lastMessageTime = Date.now();
        setDeviceOnlineStatus(true);

        const temp = parseFloat(data.temperature ?? 0);
        const hum = parseFloat(data.humidity ?? 0);
        const tds = parseFloat(data.tds ?? 0);
        const ph = parseFloat(data.ph ?? 0);
        const turb = parseFloat(data.turbidity ?? 0);

        renderSensorCards(data);

        const now = new Date();
        const timeStr = now.toLocaleTimeString('id-ID');
        const updateElem = document.getElementById('deviceLastUpdate');
        if (updateElem) updateElem.textContent = timeStr;

        if (data.uptime !== undefined) {
            const uptimeElem = document.getElementById('deviceUptime');
            if (uptimeElem) uptimeElem.textContent = formatUptime(data.uptime);
        }

        syncControlToggles(data);
        pushDataToChart(timeStr, temp, hum, tds, ph, turb, true);

        saveSensorDataToBackend({
            device_id: data.device_id || window.MQTT_CONFIG.device_id,
            temperature: temp,
            humidity: hum,
            tds: tds,
            ph: ph,
            turbidity: turb,
            relay1: data.relay1 ? 1 : 0,
            relay2: data.relay2 ? 1 : 0,
            buzzer_muted: data.buzzer_muted ? 1 : 0
        });
    }

    /**
     * Sinkronisasi toggle kontrol dengan state dari payload sensor
     */
    function syncControlToggles(data) {
        if (data.relay1 !== undefined) {
            const toggle1 = document.getElementById('relay1Toggle');
            const text1 = document.getElementById('relay1StatusText');
            if (toggle1 && text1 && toggle1.checked !== Boolean(data.relay1)) {
                toggle1.checked = Boolean(data.relay1);
                text1.textContent = toggle1.checked ? 'ON' : 'OFF';
            }
        }

        if (data.relay2 !== undefined) {
            const toggle2 = document.getElementById('relay2Toggle');
            const text2 = document.getElementById('relay2StatusText');
            if (toggle2 && text2 && toggle2.checked !== Boolean(data.relay2)) {
                toggle2.checked = Boolean(data.relay2);
                text2.textContent = toggle2.checked ? 'ON' : 'OFF';
            }
        }

        if (data.buzzer_muted !== undefined) {
            const toggleB = document.getElementById('buzzerToggle');
            const textB = document.getElementById('buzzerStatusText');
            const isBuzzerActive = !Boolean(data.buzzer_muted);
            if (toggleB && textB && toggleB.checked !== isBuzzerActive) {
                toggleB.checked = isBuzzerActive;
                textB.textContent = isBuzzerActive ? 'Aktif' : 'Mute';
            }
        }
    }

    /**
     * Memproses status perangkat (online/offline, IP, RSSI, Uptime)
     */
    function handleDeviceStatus(data) {
        lastMessageTime = Date.now();
        const isOnline = data.status !== 'offline';
        setDeviceOnlineStatus(isOnline);

        const ipElem = document.getElementById('deviceIP');
        const rssiElem = document.getElementById('deviceRSSI');
        const uptimeElem = document.getElementById('deviceUptime');

        if (ipElem && data.ip) ipElem.textContent = data.ip;
        if (rssiElem && data.rssi !== undefined) rssiElem.textContent = data.rssi + ' dBm';
        if (uptimeElem && data.uptime !== undefined) {
            uptimeElem.textContent = formatUptime(data.uptime);
        }
    }

    function handleHeartbeat() {
        lastMessageTime = Date.now();
        setDeviceOnlineStatus(true);
    }

    function setDeviceOnlineStatus(online) {
        isDeviceOnline = online;
        const dot = document.getElementById('deviceStatusDot');
        const text = document.getElementById('deviceStatus');

        if (dot && text) {
            if (online) {
                dot.classList.add('online');
                text.textContent = 'Online';
                text.style.color = 'var(--success)';
            } else {
                dot.classList.remove('online');
                text.textContent = 'Offline';
                text.style.color = 'var(--danger)';
            }
        }
    }

    function evaluateThreshold(sensor, val) {
        switch (sensor) {
            case 'temp':
                if (val >= 25 && val <= 30) return 'normal';
                if ((val >= 20 && val < 25) || (val > 30 && val <= 35)) return 'warning';
                return 'danger';
            case 'hum':
                if (val >= 40 && val <= 70) return 'normal';
                if ((val >= 30 && val < 40) || (val > 70 && val <= 80)) return 'warning';
                return 'danger';
            case 'tds':
                if (val < 300) return 'normal';
                if (val >= 300 && val <= 500) return 'warning';
                return 'danger';
            case 'ph':
                if (val >= 6.5 && val <= 8.0) return 'normal';
                if ((val >= 6.0 && val < 6.5) || (val > 8.0 && val <= 8.5)) return 'warning';
                return 'danger';
            case 'turb':
                if (val < 3.0) return 'normal';
                if (val >= 3.0 && val <= 5.0) return 'warning';
                return 'danger';
            default:
                return 'normal';
        }
    }

    function clearChartBuffer() {
        chartHistory.labels.length = 0;
        chartHistory.temperature.length = 0;
        chartHistory.humidity.length = 0;
        chartHistory.tds.length = 0;
        chartHistory.ph.length = 0;
        chartHistory.turbidity.length = 0;
    }

    function pushDataToChart(timeStr, temp, hum, tds, ph, turb, redraw = true) {
        if (!sensorChart) return;

        if (chartHistory.labels.length >= MAX_CHART_POINTS) {
            chartHistory.labels.shift();
            chartHistory.temperature.shift();
            chartHistory.humidity.shift();
            chartHistory.tds.shift();
            chartHistory.ph.shift();
            chartHistory.turbidity.shift();
        }

        chartHistory.labels.push(timeStr);
        chartHistory.temperature.push(temp);
        chartHistory.humidity.push(hum);
        chartHistory.tds.push(tds);
        chartHistory.ph.push(ph);
        chartHistory.turbidity.push(turb);

        if (redraw) sensorChart.update('none');
    }

    function saveSensorDataToBackend(payload) {
        if (window.HistoryStore) window.HistoryStore.add(payload);
    }

    function startHeartbeatMonitor() {
        setInterval(() => {
            if (!lastMessageTime) return;
            const timeDiff = Date.now() - lastMessageTime;
            if (timeDiff > 60000 && isDeviceOnline) {
                setDeviceOnlineStatus(false);
                if (typeof showToast === 'function') {
                    showToast('Perangkat ESP32 terdeteksi Offline (Timeout)', 'warning');
                }
            }
        }, 10000);
    }

    function formatUptime(seconds) {
        const sec = parseInt(seconds, 10);
        if (isNaN(sec)) return '-';

        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;

        if (h > 0) return `${h}j ${m}m`;
        if (m > 0) return `${m}m ${s}d`;
        return `${s}d`;
    }

    /**
     * Reset tampilan kartu sensor saat beralih perangkat
     */
    function resetDeviceUI() {
        ['Suhu', 'Kelembapan', 'TDS', 'PH', 'Turbidity'].forEach(id => {
            const valEl = document.getElementById('value' + id);
            const cardEl = document.getElementById('card' + id);
            if (valEl) {
                const unitEl = valEl.querySelector('.sensor-unit');
                const unitText = unitEl ? unitEl.textContent : '';
                valEl.innerHTML = `--<span class="sensor-unit">${unitText}</span>`;
                valEl.classList.remove('normal', 'warning', 'danger');
            }
            if (cardEl) {
                cardEl.classList.remove('status-normal', 'status-warning', 'status-danger');
            }
        });

        const ipEl = document.getElementById('deviceIP');
        const rssiEl = document.getElementById('deviceRSSI');
        const uptimeEl = document.getElementById('deviceUptime');
        const lastEl = document.getElementById('deviceLastUpdate');
        if (ipEl) ipEl.textContent = '-';
        if (rssiEl) rssiEl.textContent = '- dBm';
        if (uptimeEl) uptimeEl.textContent = '-';
        if (lastEl) lastEl.textContent = '-';
    }

    /**
     * Mengirim perintah kontrol relay/buzzer ke ESP32 via MQTT.
     * Mengembalikan boolean agar UI bisa membatalkan toggle jika gagal.
     */
    window.publishControl = function (action, state) {
        const boolState = Boolean(state);

        if (!mqttClient || !mqttClient.isConnected()) {
            if (typeof showToast === 'function') {
                showToast('Gagal mengirim perintah: MQTT belum terhubung', 'danger');
            }
            return false;
        }

        const success = mqttClient.publishControl(action, boolState);
        if (success) {
            const stateLabel = boolState ? 'ON' : 'OFF';
            if (typeof showToast === 'function') {
                showToast(`Perintah ${action.toUpperCase()} ${stateLabel} terkirim`, 'info');
            }
            return true;
        }
        return false;
    };

    /**
     * Beralih perangkat pada dashboard multi-device
     */
    window.onDeviceSwitch = function (newDeviceId) {
        if (!mqttClient) return;

        mqttClient.unsubscribe();
        mqttClient.deviceId = newDeviceId;
        window.MQTT_CONFIG.device_id = newDeviceId;
        mqttClient.subscribe();

        setDeviceOnlineStatus(false);
        lastMessageTime = 0;

        clearChartBuffer();
        if (sensorChart) sensorChart.update();
        resetDeviceUI();

        // Update nama & ID perangkat dari config
        const matched = (window.DEVICES || []).find(d => d.device_id === newDeviceId);
        const devNameElem = document.getElementById('deviceName');
        const devIdElem = document.getElementById('deviceId');
        if (devNameElem && matched) devNameElem.textContent = matched.name;
        if (devIdElem) devIdElem.textContent = newDeviceId;

        // Bersihkan log sesi dan muat data terakhir dari SQLite untuk device baru
        const logList = document.getElementById('activityLog');
        if (logList) logList.innerHTML = '<li class="log-empty">Belum ada aktivitas tercatat.</li>';
        loadInitialDataFromDB(newDeviceId);
    };

})();

/**
 * ============================================================
 * Telegram Bot Integration (BotFather) - IoT Water Quality
 * ============================================================
 * Menggunakan Telegram Bot API (long-polling via native fetch,
 * tanpa library tambahan dan tanpa perlu webhook/port publik).
 *
 * Fitur:
 * - /start, /help  : Menu utama dengan tombol interaktif
 * - /status, /data : Cek data 4 sensor terbaru & status device
 * - /riwayat       : Ringkasan statistik 24 jam terakhir dari SQLite
 * - /mute, /unmute : Kontrol buzzer ESP32 langsung dari Telegram
 * - /id            : Menampilkan Chat ID Anda untuk whitelist .env
 * - Alert Otomatis : Notifikasi saat kualitas air WARNING / ALERT
 * ============================================================
 */

'use strict';

class TelegramBot {
    /**
     * @param {Object} options
     * @param {string} options.token Token dari @BotFather
     * @param {string[]} options.allowedChatIds Daftar Chat ID yang diizinkan
     * @param {boolean} options.alertEnabled Aktifkan notifikasi alert otomatis
     * @param {string} options.defaultDeviceId ID perangkat default
     * @param {import('./db')} options.db Instance IoTDatabase
     * @param {import('./mqtt-collector')} options.collector Instance MqttCollector
     */
    constructor({ token, allowedChatIds = [], alertEnabled = true, defaultDeviceId = 'esp32-001', db, collector }) {
        this.token = (token || '').trim();
        this.allowedChatIds = new Set(allowedChatIds.map(id => String(id).trim()).filter(Boolean));
        this.alertEnabled = Boolean(alertEnabled);
        this.defaultDeviceId = defaultDeviceId;
        this.db = db;
        this.collector = collector;

        this.running = false;
        this.offset = 0;
        this.abortController = null;
        this.botUsername = null;
        this.lastAlertState = new Map(); // device_id -> { status, sentAt }
        this.alertCooldownMs = 5 * 60 * 1000; // 5 menit anti-spam
        this.onMqttMessageBound = (msg) => this.handleMqttAlert(msg);
    }

    isConfigured() {
        return this.token.length > 10 && !this.token.includes('TOKEN_BOT_ANDA');
    }

    async apiCall(method, body = null, signal = undefined) {
        const url = `https://api.telegram.org/bot${this.token}/${method}`;
        const opts = body
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal
            }
            : { method: 'GET', signal };

        const res = await fetch(url, opts);
        const json = await res.json();
        if (!json.ok) {
            throw new Error(json.description || `Telegram API error (${method})`);
        }
        return json.result;
    }

    async start() {
        if (!this.isConfigured()) {
            console.log('[Telegram] Token belum diisi di .env (TELEGRAM_BOT_TOKEN). Bot Telegram nonaktif.');
            return;
        }

        try {
            const me = await this.apiCall('getMe');
            this.botUsername = me.username;
            console.log(`[Telegram] Bot aktif: @${this.botUsername}`);

            await this.apiCall('setMyCommands', {
                commands: [
                    { command: 'start', description: 'Tampilkan menu utama' },
                    { command: 'status', description: 'Cek data sensor terbaru' },
                    { command: 'riwayat', description: 'Statistik 24 jam terakhir' },
                    { command: 'mute', description: 'Matikan suara buzzer (MUTE)' },
                    { command: 'unmute', description: 'Aktifkan suara buzzer' },
                    { command: 'id', description: 'Lihat Chat ID Anda' }
                ]
            }).catch(() => {});

            this.running = true;
            if (this.alertEnabled && this.collector) {
                this.collector.on('mqttMessage', this.onMqttMessageBound);
            }
            this.pollLoop();
        } catch (err) {
            console.error('[Telegram] Gagal memulai bot:', err.message);
        }
    }

    async pollLoop() {
        while (this.running) {
            this.abortController = new AbortController();
            try {
                const updates = await this.apiCall(
                    'getUpdates',
                    { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
                    this.abortController.signal
                );
                for (const upd of updates) {
                    this.offset = upd.update_id + 1;
                    await this.handleUpdate(upd);
                }
            } catch (err) {
                if (!this.running || err.name === 'AbortError') break;
                console.error('[Telegram] Polling error:', err.message);
                await new Promise(r => setTimeout(r, 4000));
            }
        }
    }

    isAuthorized(chatId) {
        if (this.allowedChatIds.size === 0) return true;
        return this.allowedChatIds.has(String(chatId));
    }

    esc(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    computeStatus(ph, tds) {
        if (ph < 6.0 || ph > 8.5 || tds > 500) return 'ALERT';
        if ((ph >= 6.0 && ph < 6.5) || (ph > 8.0 && ph <= 8.5) || (tds >= 300 && tds <= 500)) return 'WARNING';
        return 'NORMAL';
    }

    mainKeyboard() {
        return {
            inline_keyboard: [
                [
                    { text: '📊 Cek Data Terbaru', callback_data: 'cb:status' },
                    { text: '📈 Statistik 24 Jam', callback_data: 'cb:riwayat' }
                ],
                [
                    { text: '🔕 Mute Buzzer', callback_data: 'cb:mute' },
                    { text: '🔔 Aktifkan Buzzer', callback_data: 'cb:unmute' }
                ]
            ]
        };
    }

    async sendMessage(chatId, text, replyMarkup = null) {
        const body = {
            chat_id: chatId,
            text,
            parse_mode: 'HTML'
        };
        if (replyMarkup) body.reply_markup = replyMarkup;
        return this.apiCall('sendMessage', body).catch(err => {
            console.error('[Telegram] Gagal kirim pesan:', err.message);
        });
    }

    async handleUpdate(upd) {
        if (upd.callback_query) {
            const cq = upd.callback_query;
            const chatId = cq.message?.chat?.id;
            if (!chatId) return;
            await this.apiCall('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

            if (!this.isAuthorized(chatId)) {
                return this.sendMessage(chatId, `⛔ Akses ditolak.\nChat ID Anda: <code>${chatId}</code>`);
            }
            const action = cq.data;
            if (action === 'cb:status') return this.replyStatus(chatId);
            if (action === 'cb:riwayat') return this.replyHistory(chatId);
            if (action === 'cb:mute') return this.replyBuzzer(chatId, false);
            if (action === 'cb:unmute') return this.replyBuzzer(chatId, true);
            return;
        }

        const msg = upd.message;
        if (!msg || !msg.text) return;

        const chatId = msg.chat.id;
        const text = msg.text.trim();
        const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();

        if (cmd === '/id') {
            return this.sendMessage(
                chatId,
                `🆔 <b>Chat ID Anda:</b> <code>${chatId}</code>\nSalin ke <code>TELEGRAM_ALLOWED_CHAT_IDS</code> di file <code>.env</code> untuk membatasi akses bot.`
            );
        }

        if (!this.isAuthorized(chatId)) {
            return this.sendMessage(
                chatId,
                `⛔ Anda belum terdaftar di <code>TELEGRAM_ALLOWED_CHAT_IDS</code>.\nChat ID Anda: <code>${chatId}</code>`
            );
        }

        if (cmd === '/start' || cmd === '/help') {
            return this.sendMessage(
                chatId,
                `💧 <b>Water Quality Monitoring Bot</b>\n\n` +
                `Perangkat aktif: <code>${this.esc(this.defaultDeviceId)}</code>\n\n` +
                `Perintah tersedia:\n` +
                `• /status — Cek nilai sensor terbaru\n` +
                `• /riwayat — Statistik 24 jam terakhir\n` +
                `• /mute — Matikan suara buzzer\n` +
                `• /unmute — Aktifkan suara buzzer\n` +
                `• /id — Lihat Chat ID Anda`,
                this.mainKeyboard()
            );
        }

        if (cmd === '/status' || cmd === '/data') return this.replyStatus(chatId);
        if (cmd === '/riwayat' || cmd === '/history') return this.replyHistory(chatId);
        if (cmd === '/mute') return this.replyBuzzer(chatId, false);
        if (cmd === '/unmute') return this.replyBuzzer(chatId, true);
        if (cmd === '/buzzer') {
            const arg = (text.split(/\s+/)[1] || '').toLowerCase();
            if (arg === 'on' || arg === 'aktif') return this.replyBuzzer(chatId, true);
            if (arg === 'off' || arg === 'mute') return this.replyBuzzer(chatId, false);
            return this.sendMessage(chatId, 'Gunakan: <code>/buzzer on</code> atau <code>/buzzer off</code>');
        }
    }

    async replyStatus(chatId) {
        const { device, latest } = this.db.getLatest(this.defaultDeviceId, 1);
        const online = device && device.last_seen && (Date.now() - Number(device.last_seen) <= 60000) && Boolean(device.is_online);

        if (!latest) {
            return this.sendMessage(
                chatId,
                `📡 <b>${this.esc(this.defaultDeviceId)}</b>\nStatus: ${online ? '🟢 Online' : '🔴 Offline'}\n\nBelum ada data sensor tersimpan di database.`,
                this.mainKeyboard()
            );
        }

        const ph = Number(latest.ph ?? 0);
        const tds = Number(latest.tds ?? 0);
        const turb = Number(latest.turbidity ?? 0);
        const ntuTxt = (latest.turbidity_ntu !== null && latest.turbidity_ntu !== undefined)
            ? `${Number(latest.turbidity_ntu).toFixed(1)} NTU (${turb.toFixed(2)} V)`
            : `${turb.toFixed(2)} V`;
        const tempStr = (latest.temperature === null || latest.temperature === undefined)
            ? 'ERR'
            : `${Number(latest.temperature).toFixed(1)} °C`;
        const quality = this.computeStatus(ph, tds);
        const qIcon = quality === 'ALERT' ? '🚨' : (quality === 'WARNING' ? '⚠️' : '✅');
        const updatedAt = new Date(Number(latest.created_at)).toLocaleString('id-ID');

        const msg =
            `💧 <b>Status Kualitas Air</b>\n` +
            `Perangkat: <code>${this.esc(this.defaultDeviceId)}</code> (${online ? '🟢 Online' : '🔴 Offline'})\n` +
            `Kondisi: ${qIcon} <b>${quality}</b>\n\n` +
            `• <b>pH Air:</b> ${ph.toFixed(2)}\n` +
            `• <b>TDS:</b> ${tds.toFixed(0)} ppm\n` +
            `• <b>Turbidity:</b> ${ntuTxt}\n` +
            `• <b>Suhu Air:</b> ${tempStr}\n` +
            `• <b>Buzzer:</b> ${latest.buzzer_muted ? '🔕 MUTE' : '🔔 AKTIF'}\n\n` +
            `🕒 Update: ${this.esc(updatedAt)}`;

        return this.sendMessage(chatId, msg, this.mainKeyboard());
    }

    async replyHistory(chatId) {
        const endMs = Date.now();
        const startMs = endMs - 24 * 3600 * 1000;
        const res = this.db.getHistory({
            deviceId: this.defaultDeviceId,
            startMs,
            endMs,
            page: 1,
            limit: 1,
            all: false
        });
        const s = res.stats || {};
        if (!s.total) {
            return this.sendMessage(chatId, '📈 Belum ada data sensor dalam 24 jam terakhir.', this.mainKeyboard());
        }

        const avgTurbText = (s.avg_ntu !== null && s.avg_ntu !== undefined)
            ? `${Number(s.avg_ntu).toFixed(1)} NTU (${Number(s.avg_turb).toFixed(2)} V)`
            : `${Number(s.avg_turb).toFixed(2)} V`;

        const msg =
            `📈 <b>Ringkasan 24 Jam Terakhir</b>\n` +
            `Perangkat: <code>${this.esc(this.defaultDeviceId)}</code>\n` +
            `Total Sampel: <b>${Number(s.total).toLocaleString('id-ID')}</b>\n\n` +
            `• <b>Rata-rata pH:</b> ${Number(s.avg_ph).toFixed(2)}\n` +
            `• <b>Rata-rata TDS:</b> ${Number(s.avg_tds).toFixed(0)} ppm\n` +
            `• <b>Rata-rata Turbidity:</b> ${avgTurbText}\n` +
            `• <b>Rata-rata Suhu:</b> ${Number(s.avg_temp).toFixed(1)} °C`;

        return this.sendMessage(chatId, msg, this.mainKeyboard());
    }

    async replyBuzzer(chatId, active) {
        const res = this.collector.publishControl(this.defaultDeviceId, 'buzzer', active);
        if (!res.ok) {
            return this.sendMessage(chatId, `❌ Gagal mengirim perintah: ${this.esc(res.error)}`);
        }
        return this.sendMessage(
            chatId,
            active ? '🔔 Perintah <b>Buzzer AKTIF</b> terkirim ke ESP32.' : '🔕 Perintah <b>Buzzer MUTE</b> terkirim ke ESP32.',
            this.mainKeyboard()
        );
    }

    handleMqttAlert(msg) {
        if (!this.running || !this.alertEnabled || this.allowedChatIds.size === 0) return;

        if (msg.type === 'sensorData' && msg.payload) {
            const p = msg.payload;
            const ph = Number(p.ph ?? 7);
            const tds = Number(p.tds ?? 0);
            const status = (p.status && ['NORMAL', 'WARNING', 'ALERT'].includes(String(p.status).toUpperCase()))
                ? String(p.status).toUpperCase()
                : this.computeStatus(ph, tds);

            const prev = this.lastAlertState.get(msg.device_id) || { status: 'NORMAL', sentAt: 0 };
            const now = Date.now();

            if (status !== 'NORMAL' && (prev.status !== status || now - prev.sentAt >= this.alertCooldownMs)) {
                this.lastAlertState.set(msg.device_id, { status, sentAt: now });
                const icon = status === 'ALERT' ? '🚨' : '⚠️';
                const ntuAlert = (p.turbidity_ntu !== null && p.turbidity_ntu !== undefined)
                    ? `${Number(p.turbidity_ntu).toFixed(1)} NTU (${Number(p.turbidity_voltage ?? p.turbidity ?? 0).toFixed(2)} V)`
                    : `${Number(p.turbidity_voltage ?? p.turbidity ?? 0).toFixed(2)} V`;
                const text =
                    `${icon} <b>Peringatan Kualitas Air (${status})</b>\n` +
                    `Perangkat: <code>${this.esc(msg.device_id)}</code>\n` +
                    `• pH: ${ph.toFixed(2)} | TDS: ${tds.toFixed(0)} ppm\n` +
                    `• Turbidity: ${ntuAlert}`;
                for (const chatId of this.allowedChatIds) {
                    this.sendMessage(chatId, text, this.mainKeyboard());
                }
            } else if (status === 'NORMAL' && prev.status !== 'NORMAL') {
                this.lastAlertState.set(msg.device_id, { status: 'NORMAL', sentAt: now });
                const text = `✅ Kualitas air <code>${this.esc(msg.device_id)}</code> kembali <b>NORMAL</b>.`;
                for (const chatId of this.allowedChatIds) {
                    this.sendMessage(chatId, text);
                }
            }
        }
    }

    getStatus() {
        return {
            configured: this.isConfigured(),
            running: this.running,
            username: this.botUsername
        };
    }

    stop() {
        this.running = false;
        if (this.collector) {
            this.collector.off('mqttMessage', this.onMqttMessageBound);
        }
        if (this.abortController) {
            this.abortController.abort();
        }
    }
}

module.exports = TelegramBot;

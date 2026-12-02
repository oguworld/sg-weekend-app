require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios');
const webpush = require('web-push');
const rateLimit = require('express-rate-limit');

webpush.setVapidDetails(
  'mailto:oguworld@gmail.com',
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

// ─────────────────────────────────────────────
// APNs (iOSアプリ向けネイティブPush)
// 環境変数未設定時はiOS送信のみスキップ（Web Push可用性には一切影響しない）
// ─────────────────────────────────────────────
const APNS_KEY_ID     = process.env.APNS_KEY_ID;
const APNS_TEAM_ID    = process.env.APNS_TEAM_ID;
const APNS_BUNDLE_ID  = process.env.APNS_BUNDLE_ID;
const APNS_PRIVATE_KEY = process.env.APNS_PRIVATE_KEY;
const APNS_PRODUCTION  = process.env.APNS_PRODUCTION === 'true';
const APNS_ENABLED = !!(APNS_KEY_ID && APNS_TEAM_ID && APNS_BUNDLE_ID && APNS_PRIVATE_KEY);

let apnProvider = null;
if (APNS_ENABLED) {
  try {
    const apn = require('@parse/node-apn');
    apnProvider = new apn.Provider({
      token: {
        key: APNS_PRIVATE_KEY.replace(/\\n/g, '\n'),
        keyId: APNS_KEY_ID,
        teamId: APNS_TEAM_ID,
      },
      production: APNS_PRODUCTION,
    });
    console.log(`📱 APNs初期化完了（production=${APNS_PRODUCTION}）`);
  } catch (e) {
    console.warn('⚠️  APNs初期化に失敗しました。iOS向けPushはスキップされます:', e.message);
    apnProvider = null;
  }
} else {
  console.warn('⚠️  APNs関連の環境変数が未設定のため、iOS向けPushはスキップされます（Web Pushは通常通り動作します）');
}

// APNsへ1件送信。無効トークンなど恒久的な失敗時は true（削除対象）を返す
async function sendApnToToken(deviceToken, { title, body, url }) {
  if (!apnProvider) return false;
  const apn = require('@parse/node-apn');
  const note = new apn.Notification();
  note.topic = APNS_BUNDLE_ID;
  note.alert = { title, body };
  note.sound = 'default';
  note.payload = { url: url || '/' };
  try {
    const result = await apnProvider.send(note, deviceToken);
    const failure = result.failed?.[0];
    if (failure) {
      const reason = failure.response?.reason;
      const isInvalid = failure.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
      if (isInvalid) return true;
      console.error('APNs送信失敗:', failure.status, reason);
    }
    return false;
  } catch (e) {
    console.error('APNs送信エラー:', e.message);
    return false;
  }
}

const PUSH_SUBS_PATH = path.join(__dirname, 'data', 'push-subscriptions.json');
function loadPushSubs() {
  try { return JSON.parse(fs.readFileSync(PUSH_SUBS_PATH, 'utf8')); } catch { return []; }
}
function savePushSubs(subs) {
  fs.writeFileSync(PUSH_SUBS_PATH, JSON.stringify(subs, null, 2), 'utf8');
}
// 既存データ（platformフィールドなし）は 'web' にフォールバック
function subPlatform(sub) {
  return sub.platform || 'web';
}
// 緊急停止スイッチ: data/push-paused ファイルがある間は、全てのユーザー向けプッシュ(Web/iOS)を送らない(再起動不要)。
// 停止: touch data/push-paused / 再開: rm data/push-paused
const PUSH_PAUSE_FLAG = path.join(__dirname, 'data', 'push-paused');
function isPushPaused() { return fs.existsSync(PUSH_PAUSE_FLAG); }

async function sendPushToAll(cityKey, title = '最新情報を更新しました', body = 'おでかけ情報・生活情報の最新記事をチェックしてみましょう！', url = 'https://dosuru.app/?nav=news') {
  if (isPushPaused()) { console.log('[push] 緊急停止中(data/push-paused)のため送信しません'); return 0; }
  const cityConf = CITIES[cityKey] || CITIES.sg;
  const payload = JSON.stringify({ title, body, data: { url } });
  const subs = loadPushSubs();
  if (subs.length === 0) return 0;
  const expiredEndpoints = new Set();
  const expiredTokens = new Set();
  await Promise.allSettled(subs.map(async sub => {
    if (subPlatform(sub) === 'ios') {
      const invalid = await sendApnToToken(sub.deviceToken, { title, body, url });
      if (invalid) expiredTokens.add(sub.deviceToken);
      return;
    }
    try {
      await webpush.sendNotification(sub, payload);
    } catch (e) {
      if (e.statusCode === 410 || e.statusCode === 404) expiredEndpoints.add(sub.endpoint);
    }
  }));
  if (expiredEndpoints.size > 0 || expiredTokens.size > 0) {
    savePushSubs(subs.filter(s => !expiredEndpoints.has(s.endpoint) && !expiredTokens.has(s.deviceToken)));
  }
  return subs.length - expiredEndpoints.size - expiredTokens.size;
}

const app = express();
const PORT = process.env.PORT || 3000;

// ─────────────────────────────────────────────
// ADMIN AUTH
// ─────────────────────────────────────────────
function requireAdminSecret(req, res, next) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || req.headers['x-admin-secret'] !== secret) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
}

// ─────────────────────────────────────────────
// FILE LOCK UTILITY
// ─────────────────────────────────────────────
const fileLocks = {};
async function withFileLock(filePath, fn) {
  while (fileLocks[filePath]) await new Promise(r => setTimeout(r, 10));
  fileLocks[filePath] = true;
  try { return await fn(); }
  finally { fileLocks[filePath] = false; }
}

// ─────────────────────────────────────────────
// AUTH（Google/Apple Sign-In、設計書20/35/36/44。認証情報最小化方針: sub のみ保存、email/氏名/画像は一切保存しない）
// ─────────────────────────────────────────────
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const appleSignin = require('apple-signin-auth');
const JWT_SECRET = process.env.JWT_SECRET;
const GOOGLE_WEB_CLIENT_ID = process.env.GOOGLE_WEB_CLIENT_ID;
const GOOGLE_IOS_CLIENT_ID = process.env.GOOGLE_IOS_CLIENT_ID;
const googleOAuthClient = new OAuth2Client();

// Apple Sign-In（設計書44）。Services ID・App IDのどちらも未設定なら機能を無効化するフェイルセーフ（APNs実装と同パターン）
const APPLE_SERVICE_ID = process.env.APPLE_SERVICE_ID;
const APPLE_APP_ID = process.env.APPLE_APP_ID;
const APPLE_AUTH_ENABLED = !!(APPLE_SERVICE_ID && APPLE_APP_ID);
if (!APPLE_AUTH_ENABLED) {
  console.warn('[auth] APPLE_SERVICE_ID / APPLE_APP_ID が未設定のため Sign in with Apple は無効化されています');
}

// Apple Sign-In Web版CSRF対策のstateパラメータ（サーバー側インメモリMap＋5分TTL）
const appleAuthStates = new Map();
const APPLE_STATE_TTL_MS = 5 * 60 * 1000;
function issueAppleAuthState() {
  const state = crypto.randomBytes(16).toString('hex');
  appleAuthStates.set(state, { createdAt: Date.now() });
  return state;
}
function verifyAndConsumeAppleAuthState(state) {
  const entry = appleAuthStates.get(state);
  appleAuthStates.delete(state);
  if (!entry) return false;
  return (Date.now() - entry.createdAt) < APPLE_STATE_TTL_MS;
}
setInterval(() => {
  const now = Date.now();
  for (const [state, entry] of appleAuthStates.entries()) {
    if (now - entry.createdAt >= APPLE_STATE_TTL_MS) appleAuthStates.delete(state);
  }
}, 60 * 1000).unref();

const USERS_PATH = path.join(__dirname, 'data', 'users.json');
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_PATH, 'utf8')); } catch { return []; }
}
function saveUsers(users) {
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2), 'utf8');
}
function genUserId() {
  return 'usr_' + crypto.randomBytes(12).toString('hex');
}

// provider + providerSub をユニークキーに data/users.json を upsert する（email/displayName等は一切扱わない）
async function upsertUser(provider, providerSub) {
  let user;
  await withFileLock(USERS_PATH, () => {
    const users = loadUsers();
    const now = new Date().toISOString();
    const existing = users.find(u => u.provider === provider && u.providerSub === providerSub);
    if (existing) {
      existing.lastLoginAt = now;
      user = existing;
    } else {
      user = {
        userId: genUserId(),
        provider,
        providerSub,
        createdAt: now,
        lastLoginAt: now,
        subscriptions: [],
      };
      users.push(user);
    }
    saveUsers(users);
  });
  return user;
}

function issueAppJwt(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: '30d' });
}

// Authorization: Bearer <JWT> を検証し userId を返す。不正・欠如時は null（例外を投げない、任意認証用）
function verifyAppJwtOptional(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    return payload.userId || null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────
// MIDDLEWARE
// ─────────────────────────────────────────────
app.use(express.json());

// 許可オリジン（about サブドメイン + Capacitor アプリ）
const ALLOWED_ORIGINS = [
  'https://about.dosuru.app',
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost',
  'https://localhost',   // Android版CapacitorのデフォルトWebViewオリジン
];
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// index.html と sw.js はキャッシュしない
app.use((req, res, next) => {
  if (req.path === '/' || req.path === '/index.html' || req.path === '/sw.js') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

app.get('/', (req, res, next) => {
  if (req.hostname === 'about.dosuru.app') {
    return res.sendFile(path.join(__dirname, 'public', 'about.html'));
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────
// 都市設定
// ─────────────────────────────────────────────
const CITIES = {
  sg: {
    nameJa: 'シンガポール', nameEn: 'Singapore', flag: '🇸🇬', code: 'SG',
    timezone: 'Asia/Singapore',
    weatherQ: 'Singapore',
    currency: 'SGD',
    appUrl: 'https://dosuru.app/sg',
  },
  bkk: {
    nameJa: 'バンコク', nameEn: 'Bangkok', flag: '🇹🇭', code: 'BKK',
    timezone: 'Asia/Bangkok',
    weatherQ: 'Bangkok',
    currency: 'THB',
    appUrl: 'https://dosuru.app/bkk',
  },
  syd: {
    nameJa: 'シドニー', nameEn: 'Sydney', flag: '🇦🇺', code: 'SYD',
    timezone: 'Australia/Sydney',
    weatherQ: 'Sydney',
    currency: 'AUD',
    appUrl: 'https://dosuru.app/syd',
  },
};

// 都市別祝日 2026（週末tabを祝日まで拡張するため）
const CITY_HOLIDAYS = {
  sg: [
    '2026-01-01','2026-02-17','2026-02-18','2026-03-21','2026-04-03',
    '2026-05-01','2026-05-27','2026-05-31','2026-06-01',
    '2026-08-09','2026-08-10','2026-11-08','2026-11-09','2026-12-25',
  ],
  bkk: [
    '2026-01-01','2026-03-03','2026-04-06','2026-04-13','2026-04-14','2026-04-15',
    '2026-05-01','2026-05-04','2026-05-31','2026-06-01','2026-06-03',
    '2026-07-28','2026-07-29','2026-08-12','2026-10-13','2026-10-23',
    '2026-12-05','2026-12-07','2026-12-10','2026-12-31',
  ],
  syd: [
    '2026-01-01','2026-01-26','2026-04-03','2026-04-04','2026-04-05','2026-04-06',
    '2026-04-25','2026-04-27','2026-06-08','2026-08-03','2026-10-05',
    '2026-12-25','2026-12-26','2026-12-28',
  ],
};

function fmtDateLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// イベントが週（月〜日）と重なるか判定
function weekOverlap(eventStart, eventEnd, weekStart, weekEnd) {
  return eventStart <= weekEnd && eventEnd >= weekStart;
}

function resolveCity(req) {
  const c = (req.query.city || req.body?.city || 'sg').toLowerCase();
  return CITIES[c] ? c : 'sg';
}

function eventsPath(city) {
  return path.join(__dirname, 'data', city, 'events.json');
}

function calendarPath(city) {
  return path.join(__dirname, 'data', city, 'school-calendar.json');
}

function calendarEventsPath(city) {
  return path.join(__dirname, 'data', city, 'calendar-events.json');
}

// アイテムが指定の期間(rangeStart〜rangeEnd、月/年どちらの範囲にも使える)と重なるか判定（weekOverlapと同じロジック）
function monthOverlap(itemStart, itemEnd, monthStart, monthEnd) {
  return itemStart <= monthEnd && itemEnd >= monthStart;
}

// ─────────────────────────────────────────────
// データファイルの初期化
// ─────────────────────────────────────────────
const SPOTS_PATH    = path.join(__dirname, 'data', 'spots.json');
const CALENDAR_PATH = path.join(__dirname, 'data', 'sg', 'school-calendar.json');

function pendingPath(city) {
  return path.join(__dirname, 'data', city, 'pending-events.json');
}
// 都市別 pending ファイルの初期化
for (const c of ['sg', 'bkk', 'syd']) {
  const pp = pendingPath(c);
  if (!fs.existsSync(pp)) {
    fs.writeFileSync(pp, '[]', 'utf8');
    console.log(`📝 data/${c}/pending-events.json を作成しました`);
  }
}

// ─────────────────────────────────────────────
// API ROUTES
// ─────────────────────────────────────────────

// GET /api/spots — 公開済みスポット一覧
app.get('/api/spots', (req, res) => {
  try {
    const spots = JSON.parse(fs.readFileSync(SPOTS_PATH, 'utf8'));
    res.json({ spots, premium: false, lockedCount: 0, lockedPreviews: [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/events — おでかけ・イベント情報一覧
// start_date / end_date から tab を動的付与（weekend / nextweekend / afterweekend / threeweeks）
app.get('/api/events', (req, res) => {
  try {
    const city = resolveCity(req);
    const ep = eventsPath(city);
    if (!fs.existsSync(ep)) return res.json([]);
    const all = JSON.parse(fs.readFileSync(ep, 'utf8'));

    // 今日の0時
    const today = new Date(); today.setHours(0, 0, 0, 0);

    // 期限切れ・end_dateなし（常設）を除外
    // opening は start_date から2週間で非表示（データは1ヶ月保持）
    const active = all.filter(e => {
      if (!e.end_date) return false;
      if (new Date(e.end_date + 'T00:00:00') < today) return false;
      if (e.type === 'opening' && e.start_date) {
        const openLimit = new Date(e.start_date + 'T00:00:00');
        openLimit.setDate(openLimit.getDate() + 14);
        if (today > openLimit) return false;
      }
      return true;
    });
    const dow = today.getDay(); // 0=日, 1=月 ... 6=土

    // 今週の月曜を求める（日曜は -6 日、それ以外は 1-dow 日）
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    const thisMonday = new Date(today); thisMonday.setDate(today.getDate() + mondayOffset);
    const thisSunday = new Date(thisMonday); thisSunday.setDate(thisMonday.getDate() + 6);

    // 来週・2週後・3週後の月〜日
    const nextMonday      = new Date(thisMonday); nextMonday.setDate(thisMonday.getDate() + 7);
    const nextSunday      = new Date(thisSunday); nextSunday.setDate(thisSunday.getDate() + 7);
    const afterMonday     = new Date(thisMonday); afterMonday.setDate(thisMonday.getDate() + 14);
    const afterSunday     = new Date(thisSunday); afterSunday.setDate(thisSunday.getDate() + 14);
    const threeMonday     = new Date(thisMonday); threeMonday.setDate(thisMonday.getDate() + 21);
    const threeSunday     = new Date(thisSunday); threeSunday.setDate(thisSunday.getDate() + 21);

    const tagged = active.map(e => {
      if (!e.start_date || !e.end_date) return { ...e, tab: 'weekend' };
      const start = new Date(e.start_date + 'T00:00:00');
      let end     = new Date(e.end_date   + 'T00:00:00');
      // opening はタブ表示もオープン日から2週間でキャップ
      if (e.type === 'opening') {
        const openLimit = new Date(e.start_date + 'T00:00:00');
        openLimit.setDate(openLimit.getDate() + 14);
        if (end > openLimit) end = openLimit;
      }

      const tabs = [];
      if (weekOverlap(start, end, thisMonday,  thisSunday))  tabs.push('weekend');
      if (weekOverlap(start, end, nextMonday,  nextSunday))  tabs.push('nextweekend');
      if (weekOverlap(start, end, afterMonday, afterSunday)) tabs.push('afterweekend');
      if (weekOverlap(start, end, threeMonday, threeSunday)) tabs.push('threeweeks');
      if (tabs.length === 0) return { ...e, tab: 'future', tabs: [] };
      return { ...e, tab: tabs[0], tabs };
    }).filter(Boolean);

    res.json(tagged);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/life-info — シンガポール在住日本人向け生活情報・ニュース一覧（設計書172）
// data/{city}/life-info.json が存在しない場合は空配列を返す（エラーにしない）
app.get('/api/life-info', (req, res) => {
  try {
    const city = resolveCity(req);
    const p = path.join(__dirname, 'data', city, 'life-info.json');
    if (!fs.existsSync(p)) return res.json([]);
    let items = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(items)) items = [];

    const category = (req.query.category || '').toLowerCase();
    const VALID_CATEGORIES = ['admin', 'weather', 'transport', 'community', 'health', 'education', 'blog'];
    if (VALID_CATEGORIES.includes(category)) {
      items = items.filter(item => item.category === category);
    }

    items.sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));

    res.json(items);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/sponsored-cards — PRカード（スポンサー広告枠）一覧（設計書23フェーズ2・設計書29）
// data/{city}/sponsored-cards.json が存在しない場合は空配列を返す（エラーにしない）
app.get('/api/sponsored-cards', (req, res) => {
  try {
    const city = resolveCity(req);
    const p = path.join(__dirname, 'data', city, 'sponsored-cards.json');
    if (!fs.existsSync(p)) return res.json([]);
    const cards = JSON.parse(fs.readFileSync(p, 'utf8'));
    res.json(Array.isArray(cards) ? cards : []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/config — 認証不要、公開情報のみを返す軽量エンドポイント
// （アカウント連携機能削除に伴い、Google/Apple Sign-In関連フィールドは削除済み。現状フロントからの参照なし）
app.get('/api/config', (req, res) => {
  res.json({});
});

// ─────────────────────────────────────────────
// 公開いいね機能（設計書210→設計書211で双方向トグルに変更）
// 認証不要・ON/OFF双方向トグル（何度でも切り替え可能）。連打・水増し防止は端末側localStorageのみで、
// サーバー側は「1リクエストにつき+1/-1固定」でパラメータ改ざん（任意値の直接指定）のみ防ぐ。
// data/sg/likes.json（gitignore対象）: { "event:evt_abc123": { "count": 12 }, "news:9f2a1c...": { "count": 3 } }
// ─────────────────────────────────────────────
const LIKES_PATH = path.join(__dirname, 'data', 'sg', 'likes.json');
const LIKE_ITEM_TYPES = ['event', 'news'];
function loadLikes() {
  try { return JSON.parse(fs.readFileSync(LIKES_PATH, 'utf8')); } catch { return {}; }
}
function saveLikes(likes) {
  fs.mkdirSync(path.dirname(LIKES_PATH), { recursive: true });
  fs.writeFileSync(LIKES_PATH, JSON.stringify(likes, null, 2), 'utf8');
}

// GET /api/likes?itemType=event|news — 該当itemTypeの全いいね件数を一括取得。認証不要
app.get('/api/likes', (req, res) => {
  try {
    const itemType = (req.query.itemType || '').toLowerCase();
    if (!LIKE_ITEM_TYPES.includes(itemType)) {
      return res.status(400).json({ error: 'itemType must be one of: event, news' });
    }
    const likes = loadLikes();
    const prefix = `${itemType}:`;
    const result = {};
    for (const key of Object.keys(likes)) {
      if (key.startsWith(prefix)) {
        const itemId = key.slice(prefix.length);
        result[itemId] = likes[key]?.count || 0;
      }
    }
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/likes — { itemType, itemId, action } を受け取り、該当キーのcountを+1/-1固定で増減。認証不要
// action は 'like'（+1、未指定時のデフォルト＝後方互換） / 'unlike'（-1、0未満にはならない）の2値のみ許可
// クライアントからcount値は受け取らない（パラメータ改ざん防止）。双方向トグル（設計書211）
app.post('/api/likes', async (req, res) => {
  try {
    const itemType = (req.body?.itemType || '').toLowerCase();
    const itemId = req.body?.itemId;
    const action = req.body?.action === undefined ? 'like' : req.body.action;
    if (!LIKE_ITEM_TYPES.includes(itemType) || typeof itemId !== 'string' || itemId.trim() === '') {
      return res.status(400).json({ error: 'itemType must be event/news and itemId must be a non-empty string' });
    }
    if (action !== 'like' && action !== 'unlike') {
      return res.status(400).json({ error: 'action must be one of: like, unlike' });
    }
    const key = `${itemType}:${itemId}`;
    let newCount;
    await withFileLock(LIKES_PATH, () => {
      const likes = loadLikes();
      const current = likes[key]?.count || 0;
      newCount = action === 'unlike' ? Math.max(0, current - 1) : current + 1;
      likes[key] = { count: newCount };
      saveLikes(likes);
    });
    res.json({ count: newCount });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/sales — セール情報一覧（events.json の type==='sale' のみ返す）
app.get('/api/sales', (req, res) => {
  try {
    const city = resolveCity(req);
    const ep = eventsPath(city);
    if (!fs.existsSync(ep)) return res.json([]);
    const all = JSON.parse(fs.readFileSync(ep, 'utf8'));
    res.json(all.filter(e => e.type === 'sale'));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/weather — 今週末の天気予報（OpenWeatherMap）
app.get('/api/weather', async (req, res) => {
  const apiKey = process.env.OPENWEATHER_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'OPENWEATHER_API_KEY not set' });
  }
  try {
    const city = resolveCity(req);
    const weatherQ = CITIES[city].weatherQ;
    const response = await axios.get(
      `https://api.openweathermap.org/data/2.5/forecast?q=${encodeURIComponent(weatherQ)}&appid=${apiKey}&units=metric&lang=ja`
    );
    // 今週の土曜日の正午に最も近い予報を取得
    const today = new Date();
    const diffToSat = (6 - today.getDay() + 7) % 7 || 7;
    const sat = new Date(today);
    sat.setDate(today.getDate() + diffToSat);
    sat.setHours(12, 0, 0, 0);
    const satTimestamp = Math.floor(sat.getTime() / 1000);
    const forecast = response.data.list.reduce((prev, curr) =>
      Math.abs(curr.dt - satTimestamp) < Math.abs(prev.dt - satTimestamp) ? curr : prev
    );
    res.json({
      condition: forecast.weather[0].main,
      temp: Math.round(forecast.main.temp),
      description: forecast.weather[0].description,
      humidity: forecast.main.humidity,
      icon: forecast.weather[0].icon,
    });
  } catch (e) {
    console.error('Weather API error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/school-calendar — 長期休暇設定
// GET /api/widget-stats — ホーム画面上部の指標ウィジェット（為替・天気・PSI）
// 為替: open.er-api.com（無料・キー不要、exchangerate-api.comの無料版。166通貨全件を1回で返す）/ 天気: OpenWeatherMap（既存キー流用、降水確率付き）/ PSI: data.gov.sg（SGのみ）
// フィールドごとに個別キャッシュ（1つが取得失敗しても他のフィールドの鮮度に影響しない。
// 失敗時は古いキャッシュ値があればそれをフォールバックとして返す）
const widgetStatsCache = new Map(); // city -> { exchangeRate: {value,cachedAt}, weather: {...}, psi: {...} }
// くらし画面「かんたん換算」(設計書236)対象12通貨。open.er-api.comのratesから抽出する
const FX_QUICK_CURRENCIES = ['JPY', 'IDR', 'MYR', 'THB', 'VND', 'INR', 'AUD', 'PHP', 'TWD', 'HKD', 'USD', 'EUR'];
// フィールドごとにTTLを個別化（設計書213）。元データの更新頻度・体感上の鮮度要求に応じて調整。
const WIDGET_STATS_TTL_MS = {
  exchangeRate: 30 * 60 * 1000,  // 30分（元データが平日1日1回更新のため現状維持）
  weather:      20 * 60 * 1000,  // 20分（OpenWeatherMap無料プランは3時間おき予報のため大幅短縮は無意味）
  psi:          10 * 60 * 1000,  // 10分（NEA側は概ね1時間更新と推測、待たせすぎない範囲で短縮）
  pm25:         10 * 60 * 1000,  // 10分（中心部のPM2.5 1時間値。2026-10-19にくらし画面の指標をPSIからPM2.5に変更したため追加）
  nowcast:      10 * 60 * 1000,  // 10分（NEA側は概ね30分更新と推測、スコール検知の機能目的から短縮の意義大）
  dengue:       60 * 60 * 1000,  // 60分（元データが日次更新のため延長。新API方式で2段階リクエストのためコストもやや高い）
  uv:           15 * 60 * 1000,  // 15分（設計書237。NEA系は10分、天気は20分なので中間的な値）
};

function psiLevel(value) {
  if (value <= 50) return '良好';
  if (value <= 100) return '普通';
  if (value <= 200) return '要注意';
  if (value <= 300) return '健康に悪い';
  return '危険';
}

// NEAのPM2.5(1時間値)の区分。出典: https://www.haze.gov.sg/resources/1-hr-pm2.5-readings(2026-10-19確認)
// Band1 0-55 通常 / Band2 56-150 やや高い / Band3 151-250 高い / Band4 251以上 非常に高い。
// public/app.js の _PM25_BANDS と、しきい値・ラベルを必ず一致させること
function pm25Level(value) {
  if (value <= 55) return '通常';
  if (value <= 150) return 'やや高い';
  if (value <= 250) return '高い';
  return '非常に高い';
}

// NEA(シンガポール気象庁)の2時間先ナウキャスト予報の日本語訳＋深刻度（スコール等の急変を検知するため）
// 深刻度が高い項目ほど数値を大きくし、全地域中で最も深刻な状況を「今の空模様」として採用する
const NOWCAST_SEVERITY = [
  ['Heavy Thundery Showers with Gusty Winds', 9, '激しい雷雨・突風'],
  ['Heavy Thundery Showers', 8, '激しい雷雨'],
  ['Thundery Showers', 7, '雷雨'],
  ['Heavy Showers', 6, '激しいにわか雨'],
  ['Heavy Rain', 6, '激しい雨'],
  ['Showers', 5, 'にわか雨'],
  ['Moderate Rain', 5, 'まとまった雨'],
  ['Light Showers', 4, '小雨(にわか雨)'],
  ['Light Rain', 4, '小雨'],
  ['Passing Showers', 3, '通り雨'],
  ['Windy', 2, '風が強い'],
  ['Mist', 2, '霧'],
  ['Fog', 2, '濃霧'],
  ['Hazy', 2, 'ヘイズ(煙霧)'],
  ['Slightly Hazy', 1, 'やや煙霧'],
  ['Cloudy', 1, '曇り'],
  ['Partly Cloudy', 0, '一部曇り'],
  ['Fair', 0, '晴れ'],
];
function classifyNowcast(text) {
  const base = text.replace(/\s*\((Day|Night)\)\s*$/i, '').trim();
  const match = NOWCAST_SEVERITY.find(([key]) => base === key);
  return match ? { severity: match[1], ja: match[2] } : { severity: -1, ja: base };
}

function dengueLevel(clusterCount) {
  if (clusterCount === 0) return '警報なし';
  if (clusterCount <= 5) return '注意';
  if (clusterCount <= 15) return '警戒';
  return '厳重警戒';
}

// UV指数の3段階(設計書237。緑/黄/赤の3色方針に合わせ、WHOの5段階(Low/Moderate/High/VeryHigh/Extreme)を単純化)
// public/app.jsのSTAT_CRITERIA.uvと、しきい値・ラベルを必ず一致させること
function uvLevel(value) {
  if (value <= 2) return '低い';
  if (value <= 7) return '高い';
  return '非常に高い';
}

// data.gov.sgの新API（ダウンロードURLを一度発行してから取得する2段階方式）
async function fetchDataGovSgDataset(datasetId) {
  const poll = await axios.get(`https://api-open.data.gov.sg/v1/public/api/datasets/${datasetId}/poll-download`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeout: 6000,
  });
  const url = poll.data.data.url;
  const file = await axios.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 });
  return file.data;
}

app.get('/api/widget-stats', async (req, res) => {
  const city = resolveCity(req);
  const cityCache = widgetStatsCache.get(city) || {};
  const currency = CITIES[city].currency;
  const now = Date.now();
  const isFresh = (field) => cityCache[field] && now - cityCache[field].cachedAt < WIDGET_STATS_TTL_MS[field];

  const [fxSettled, weatherSettled, psiSettled, nowcastSettled, dengueSettled, pm25Settled, uvSettled] = await Promise.allSettled([
    isFresh('exchangeRate') ? Promise.resolve(null) : axios.get(`https://open.er-api.com/v6/latest/${currency}`, { timeout: 6000 }),
    isFresh('weather') || !process.env.OPENWEATHER_API_KEY
      ? Promise.resolve(null)
      : axios.get(`https://api.openweathermap.org/data/2.5/forecast?q=${encodeURIComponent(CITIES[city].weatherQ)}&appid=${process.env.OPENWEATHER_API_KEY}&units=metric&lang=ja`, { timeout: 6000 }),
    isFresh('psi') || city !== 'sg'
      ? Promise.resolve(null)
      : axios.get('https://api.data.gov.sg/v1/environment/psi', { timeout: 6000 }),
    isFresh('nowcast') || city !== 'sg'
      ? Promise.resolve(null)
      : axios.get('https://api.data.gov.sg/v1/environment/2-hour-weather-forecast', { timeout: 6000 }),
    isFresh('dengue') || city !== 'sg'
      ? Promise.resolve(null)
      : fetchDataGovSgDataset('d_dbfabf16158d1b0e1c420627c0819168'),
    isFresh('pm25') || city !== 'sg'
      ? Promise.resolve(null)
      : axios.get('https://api.data.gov.sg/v1/environment/pm25', { timeout: 6000 }),
    isFresh('uv') || city !== 'sg'
      ? Promise.resolve(null)
      : axios.get('https://api.data.gov.sg/v1/environment/uv-index', { timeout: 6000 }),
  ]);

  if (fxSettled.status === 'fulfilled' && fxSettled.value) {
    const rates = fxSettled.value.data.rates;
    cityCache.exchangeRate = { value: rates.JPY, cachedAt: now };
    const fxRates = {};
    for (const code of FX_QUICK_CURRENCIES) {
      if (Number.isFinite(rates[code])) fxRates[code] = rates[code];
    }
    cityCache.fxRates = { value: fxRates, cachedAt: now };
  } else if (fxSettled.status === 'rejected') {
    console.error('widget-stats fx error:', fxSettled.reason.message);
  }

  if (weatherSettled.status === 'fulfilled' && weatherSettled.value) {
    const nowSec = now / 1000;
    const list = weatherSettled.value.data.list;
    const next = list.find(item => item.dt >= nowSec) || list[0];
    cityCache.weather = {
      value: {
        temp: Math.round(next.main.temp),
        rainProbPercent: Math.round((next.pop || 0) * 100),
        condition: next.weather[0].main,
      },
      cachedAt: now,
    };
  } else if (weatherSettled.status === 'rejected') {
    console.error('widget-stats weather error:', weatherSettled.reason.message);
  }

  if (psiSettled.status === 'fulfilled' && psiSettled.value) {
    const readings = psiSettled.value.data.items[0].readings.psi_twenty_four_hourly;
    const values = Object.values(readings);
    const central = Number.isFinite(readings.central) ? readings.central : Math.round(values.reduce((a, b) => a + b, 0) / values.length);
    cityCache.psi = { value: { value: central, level: psiLevel(central) }, cachedAt: now };
  } else if (psiSettled.status === 'rejected') {
    console.error('widget-stats psi error:', psiSettled.reason.message);
  }

  // 中心部のPM2.5(1時間値)。くらし画面の指標ウィジェットの値(2026-10-19)。取得に失敗しても、他のフィールド(psiを含む)には影響しない
  if (pm25Settled.status === 'fulfilled' && pm25Settled.value) {
    try {
      const central = pm25Settled.value.data.items[0].readings.pm25_one_hourly.central;
      if (Number.isFinite(central)) cityCache.pm25 = { value: { value: central, level: pm25Level(central) }, cachedAt: now };
    } catch (e) {
      console.error('widget-stats pm25 parse error:', e.message);
    }
  } else if (pm25Settled.status === 'rejected') {
    console.error('widget-stats pm25 error:', pm25Settled.reason.message);
  }

  if (nowcastSettled.status === 'fulfilled' && nowcastSettled.value) {
    const forecasts = nowcastSettled.value.data.items[0].forecasts;
    let worst = { severity: -1, ja: '晴れ' };
    for (const f of forecasts) {
      const c = classifyNowcast(f.forecast);
      if (c.severity > worst.severity) worst = c;
    }
    cityCache.nowcast = { value: { text: worst.ja }, cachedAt: now };
  } else if (nowcastSettled.status === 'rejected') {
    console.error('widget-stats nowcast error:', nowcastSettled.reason.message);
  }

  if (dengueSettled.status === 'fulfilled' && dengueSettled.value) {
    const features = dengueSettled.value.features || [];
    const clusterCount = features.length;
    const totalCases = features.reduce((sum, f) => sum + (f.properties.CASE_SIZE || 0), 0);
    cityCache.dengue = { value: { clusterCount, totalCases, level: dengueLevel(clusterCount) }, cachedAt: now };
  } else if (dengueSettled.status === 'rejected') {
    console.error('widget-stats dengue error:', dengueSettled.reason.message);
  }

  // UV指数(設計書237)。おでかけ画面の指標ウィジェット(旧降水確率)用。取得に失敗しても他フィールドには影響しない
  if (uvSettled.status === 'fulfilled' && uvSettled.value) {
    try {
      const value = uvSettled.value.data.items[0].index[0].value;
      if (Number.isFinite(value)) cityCache.uv = { value: { value, level: uvLevel(value) }, cachedAt: now };
    } catch (e) {
      console.error('widget-stats uv parse error:', e.message);
    }
  } else if (uvSettled.status === 'rejected') {
    console.error('widget-stats uv error:', uvSettled.reason.message);
  }

  widgetStatsCache.set(city, cityCache);

  const result = {};
  if (cityCache.exchangeRate) result.exchangeRate = cityCache.exchangeRate.value;
  if (cityCache.fxRates) result.fxRates = cityCache.fxRates.value;   // くらし画面「かんたん換算」(設計書236)用。12通貨
  if (cityCache.weather) result.weather = cityCache.weather.value;
  if (cityCache.psi) result.psi = cityCache.psi.value;
  if (cityCache.pm25) result.pm25 = cityCache.pm25.value;   // 新アプリ(1.8.16以降)はこれを指標に使う。旧アプリは従来のpsiを使い続ける
  if (cityCache.nowcast) result.nowcast = cityCache.nowcast.value;
  if (cityCache.dengue) result.dengue = cityCache.dengue.value;
  if (cityCache.uv) result.uv = cityCache.uv.value;   // 設計書237。おでかけ画面のUV指数(旧降水確率)
  res.json(result);
});

// GET /api/psi-detail?city=sg — PSIをタップした時の詳細(設計書234)。エリア別の現在値(PSI 24時間値・PM2.5 1時間値)を返す。
// /api/widget-statsとは別ルートで、旧アプリには影響しない。時刻ごとの推移(history)は2026-10-19に廃止した。
// 2つの取得元(data.gov.sg)のうち失敗したものは、その項目だけ欠けて(null)残りを返す。全て失敗した時だけ502。
// psiLevel()は/api/widget-statsと共通(しきい値・ラベルを必ず一致させる)。
const PSI_DETAIL_REGIONS = [
  { id: 'north', name: '北部' }, { id: 'west', name: '西部' }, { id: 'central', name: '中心部' },
  { id: 'east', name: '東部' }, { id: 'south', name: '南部' },
];
const PSI_DETAIL_TTL_MS = { psiNow: 10 * 60 * 1000, pm25Now: 10 * 60 * 1000 };
const psiDetailCache = {};   // key -> { value, cachedAt }。取得に失敗した時は、古い値があればそれを返す
async function psiDetailCached(key, fetcher) {
  const now = Date.now();
  const c = psiDetailCache[key];
  if (c && now - c.cachedAt < PSI_DETAIL_TTL_MS[key]) return c.value;
  try {
    const value = await fetcher();
    psiDetailCache[key] = { value, cachedAt: now };
    return value;
  } catch (e) {
    console.error(`psi-detail ${key} error:`, e.message);
    return c ? c.value : null;
  }
}
async function fetchNeaItems(path, dates) {
  const results = await Promise.allSettled(dates.map(d =>
    axios.get(`https://api.data.gov.sg/v1/environment/${path}${d ? `?date=${d}` : ''}`, { timeout: 6000 })));
  const items = [];
  let ok = 0;
  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value.data && r.value.data.items)) { ok++; items.push(...r.value.data.items); }
  }
  if (ok === 0) throw new Error(`${path} の取得に失敗しました`);
  return items;
}

app.get('/api/psi-detail', async (req, res) => {
  const city = resolveCity(req);
  if (city !== 'sg') return res.status(404).json({ error: 'この都市は対象外です' });
  try {
    const [psiNow, pm25Now] = await Promise.all([
      psiDetailCached('psiNow', () => fetchNeaItems('psi', [null])),
      psiDetailCached('pm25Now', () => fetchNeaItems('pm25', [null])),
    ]);
    if (!psiNow && !pm25Now) return res.status(502).json({ error: 'PSIのデータを取得できませんでした' });

    const nowPsi = psiNow && psiNow[0] ? psiNow[0] : null;
    const nowPm25 = pm25Now && pm25Now[0] ? pm25Now[0] : null;
    const psiVals = nowPsi && nowPsi.readings ? nowPsi.readings.psi_twenty_four_hourly || {} : {};
    const pm25Vals = nowPm25 && nowPm25.readings ? nowPm25.readings.pm25_one_hourly || {} : {};
    const num = v => (Number.isFinite(v) ? v : null);
    const regions = PSI_DETAIL_REGIONS.map(r => {
      const psi = num(psiVals[r.id]);
      return { id: r.id, name: r.name, psi, level: psi === null ? null : psiLevel(psi), pm25: num(pm25Vals[r.id]) };
    });

    res.set('Cache-Control', 'public, max-age=300');
    res.json({ updatedAt: nowPsi ? nowPsi.timestamp : (nowPm25 ? nowPm25.timestamp : null), regions });
  } catch (e) {
    console.error('psi-detail error:', e.message);
    res.status(502).json({ error: 'PSIのデータを取得できませんでした' });
  }
});

// GET /api/rainfall-detail?city=sg — くらし画面「2時間予報」タップの雨量観測マップ(設計書238→設計書239でアニメーション対応→2026-10-20に間隔を10分へ変更→同日、10分の倍数の時刻(8:00/8:10/8:20...)だけを残す方式に修正→同日、直近1時間(60分・7コマ)に拡張)。
// data.gov.sgの雨量観測データ(約89地点)を、直近1時間(60分、10分間隔、最大7コマ)の時系列で返す。
// /api/psi-detailと同じパターン(TTLキャッシュ・取得失敗時は古い値へフォールバック・city!=='sg'は404)。
const RAINFALL_DETAIL_TTL_MS = 10 * 60 * 1000;
const RAINFALL_DETAIL_MAX_FRAMES = 7;   // 10分間隔×7=直近1時間(60分)。0,10,20,30,40,50,60分前の7コマ
// 外部APIは5分間隔のバッチ(新しい順)を返す。「インデックスを1つ飛ばし」だと起点が5分刻み(8:05等)の場合に
// 10の倍数からズレるため、各バッチのtimestampを見て分が10の倍数(0/10/20/30/40/50)のものだけを残す方式にする。
// 5分間隔のデータから10分刻みを7個集めるには理論上13件で足りるが、取得タイミングのブレに備えて多めに確保する。
const RAINFALL_DETAIL_NEEDED_BLOCKS = 20;
// timestampの分が10の倍数かどうか。タイムゾーンオフセット付きのISO8601文字列(例: "2026-10-20T13:30:00+08:00")から
// 文字列のまま分を抜き出す(Dateでパースしてローカルタイムゾーンに依存するズレを避けるため)。
function isRainfallTenMinuteMark(isoTimestamp) {
  const m = /T\d{2}:(\d{2}):/.exec(isoTimestamp || '');
  return !!m && Number(m[1]) % 10 === 0;
}
let rainfallDetailCache = null;   // { value, cachedAt }。取得失敗時は古い値があればそれを返す
async function rainfallDetailCached() {
  const now = Date.now();
  if (rainfallDetailCache && now - rainfallDetailCache.cachedAt < RAINFALL_DETAIL_TTL_MS) return rainfallDetailCache.value;
  try {
    // date=を付けると、その日の5分間隔の複数バッチ(新しい順)が返る(date=無しだと最新1件のみ)。SGT基準の今日の日付を渡す。
    const todaySgt = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const res = await axios.get('https://api-open.data.gov.sg/v2/real-time/api/rainfall', {
      params: { date: todaySgt },
      timeout: 8000,
    });
    const stations = (res.data && res.data.data && res.data.data.stations) || [];
    const readingsBlocks = (res.data && res.data.data && res.data.data.readings) || [];
    if (readingsBlocks.length === 0) throw new Error('rainfall readings empty');
    const stationsOut = stations
      .filter(s => s && s.id && s.location)
      .map(s => ({
        id: s.id,
        name: s.name || s.id,
        lat: s.location.latitude,
        lng: s.location.longitude,
      }));
    if (stationsOut.length === 0) throw new Error('rainfall stations empty');
    // 分が10の倍数(0/10/20/30/40/50)のバッチだけを残し、新しい順の先頭から最大7コマを抽出する。
    // 件数が足りない場合(取得期間が短い等)は取得できた範囲でそのまま返す。
    const blocksAvailable = readingsBlocks.slice(0, RAINFALL_DETAIL_NEEDED_BLOCKS);
    const selectedBlocks = blocksAvailable.filter(block => isRainfallTenMinuteMark(block && block.timestamp));
    const frames = selectedBlocks.slice(0, RAINFALL_DETAIL_MAX_FRAMES).map(block => {
      const values = {};
      (block && block.data || []).forEach(r => { if (r && r.stationId) values[r.stationId] = r.value; });
      return { timestamp: block ? block.timestamp : null, values };
    });
    const value = { updatedAt: frames[0] ? frames[0].timestamp : null, stations: stationsOut, frames };
    rainfallDetailCache = { value, cachedAt: now };
    return value;
  } catch (e) {
    console.error('rainfall-detail error:', e.message);
    return rainfallDetailCache ? rainfallDetailCache.value : null;
  }
}
app.get('/api/rainfall-detail', async (req, res) => {
  const city = resolveCity(req);
  if (city !== 'sg') return res.status(404).json({ error: 'この都市は対象外です' });
  try {
    const data = await rainfallDetailCached();
    if (!data) return res.status(502).json({ error: '雨量データを取得できませんでした' });
    res.set('Cache-Control', 'public, max-age=300');
    res.json(data);
  } catch (e) {
    console.error('rainfall-detail route error:', e.message);
    res.status(502).json({ error: '雨量データを取得できませんでした' });
  }
});

// GET /api/school-calendar — 長期休暇設定
app.get('/api/school-calendar', (req, res) => {
  try {
    const city = resolveCity(req);
    res.json(JSON.parse(fs.readFileSync(calendarPath(city), 'utf8')));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/calendar?city=sg&year=YYYY — カレンダー画面用（祝日・主要行事・学校休暇を1年分まとめて返す。実イベントは件数過多のため対象外）
app.get('/api/calendar', (req, res) => {
  try {
    const city = resolveCity(req);
    const year = req.query.year || new Date().getFullYear().toString();
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const result = [];

    // 手動キュレーションデータ（祝日・主要行事・季節イベント・締切）
    try {
      const curated = JSON.parse(fs.readFileSync(calendarEventsPath(city), 'utf8'));
      for (const item of curated.items || []) {
        const end = item.endDate || item.date;
        if (monthOverlap(item.date, end, yearStart, yearEnd)) {
          result.push({
            id: item.id, category: item.category, date: item.date, endDate: item.endDate,
            name: item.name, note: item.note, confirmed: item.confirmed,
            ...(item.triviaKey ? { triviaKey: item.triviaKey } : {}),
          });
        }
      }
    } catch (e) { /* ファイル未作成の場合は無視 */ }

    // 学校休暇（school-calendar.json＝日本人学校(SIJS)の休暇をcategory:'school-vacation'として正規化。
    // シンガポールのローカル校(MOE)の休暇はcalendar-events.json側に直接収録し、ここでは名称に「日本人学校」と付けて区別する）
    try {
      const school = JSON.parse(fs.readFileSync(calendarPath(city), 'utf8'));
      for (const v of school.vacations || []) {
        if (monthOverlap(v.start, v.end, yearStart, yearEnd)) {
          result.push({
            id: `school-${v.start}`, category: 'school-vacation', date: v.start, endDate: v.end,
            name: `日本人学校: ${v.name}`, note: null, confirmed: true,
          });
        }
      }
    } catch (e) { /* ファイル未作成の場合は無視 */ }

    result.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// FARE_SEASONS_PATH: 手書きで磨くコンテンツのため data/ 外（git管理対象）に配置（設計書222）
const FARE_SEASONS_PATH = path.join(__dirname, 'content', 'fare-seasons.json');

// 開始日〜終了日(YYYY-MM-DD)が重なる月番号(1〜12)の集合を返す。年をまたぐ休暇にも対応。
function monthsInRange(startStr, endStr) {
  const months = new Set();
  const start = new Date(startStr + 'T00:00:00');
  const end = new Date((endStr || startStr) + 'T00:00:00');
  if (isNaN(start) || isNaN(end) || start > end) return months;
  const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  const endCursor = new Date(end.getFullYear(), end.getMonth(), 1);
  // 安全弁: 最大36か月分まで（通常の休暇期間なら数か月以内で収まる）
  let guard = 0;
  while (cursor <= endCursor && guard < 36) {
    months.add(cursor.getMonth() + 1);
    cursor.setMonth(cursor.getMonth() + 1);
    guard++;
  }
  return months;
}

// シンガポールの学校休暇（MOE＝ローカル校、SIJS＝日本人学校）が及ぶ月番号をcalendar-events.json/school-calendar.jsonから計算
// （手書きの月配列を二重管理しないため、既存カレンダーデータから都度算出する。設計書222）
function computeSchoolHolidayMonths(city) {
  const moe = new Set();
  const sijs = new Set();
  try {
    const curated = JSON.parse(fs.readFileSync(calendarEventsPath(city), 'utf8'));
    for (const item of curated.items || []) {
      if (item.category === 'school-vacation' && typeof item.name === 'string' && item.name.startsWith('ローカル校:')) {
        for (const m of monthsInRange(item.date, item.endDate || item.date)) moe.add(m);
      }
    }
  } catch (e) { /* ファイル未作成の場合は無視 */ }
  try {
    const school = JSON.parse(fs.readFileSync(calendarPath(city), 'utf8'));
    for (const v of school.vacations || []) {
      for (const m of monthsInRange(v.start, v.end)) sijs.add(m);
    }
  } catch (e) { /* ファイル未作成の場合は無視 */ }
  return { moe: [...moe].sort((a, b) => a - b), sijs: [...sijs].sort((a, b) => a - b) };
}

// GET /api/fare-seasons?city=sg — 航空券シーズン表（SG発、5段階ヒートマップの目安データ。実運賃は扱わない。設計書222）
app.get('/api/fare-seasons', (req, res) => {
  try {
    const city = resolveCity(req);
    const data = JSON.parse(fs.readFileSync(FARE_SEASONS_PATH, 'utf8'));
    // 固定データなので1日キャッシュ。即反映したい時はクライアントの取得URLの &v= を上げる(CLAUDE.md参照)
    res.set('Cache-Control', 'public, max-age=86400');
    res.json({ ...data, schoolHolidays: computeSchoolHolidayMonths(city) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 新機能の紹介(What's New)。内容は手書きのコンテンツのため data/ 外(git管理対象)。画像は public/ に置くとアプリに同梱されるため content/ に置く（設計書227）
const WHATS_NEW_PATH = path.join(__dirname, 'content', 'whats-new.json');
app.use('/whats-new-images', express.static(path.join(__dirname, 'content', 'whats-new', 'images'), { maxAge: '1d' }));

// GET /api/whats-new?version=X.Y.Z — その版の紹介内容。無い・不正・ファイル欠落・壊れたJSONは、いずれも { entry: null }（常に200）
app.get('/api/whats-new', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  const version = String(req.query.version || '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) return res.json({ entry: null });
  try {
    const data = JSON.parse(fs.readFileSync(WHATS_NEW_PATH, 'utf8'));
    const entries = data && data.entries;
    const entry = entries && Object.prototype.hasOwnProperty.call(entries, version) ? entries[version] : null;
    res.json({ entry: entry || null });
  } catch (_) {
    res.json({ entry: null });
  }
});

// POST /api/debug-log — 実機デバッグ用ログ収集（原因特定後に削除すること）
app.post('/api/debug-log', (req, res) => {
  const line = JSON.stringify({ receivedAt: new Date().toISOString(), ...req.body }) + '\n';
  const logPath = path.join(__dirname, 'logs', 'debug-nav.log');
  // 無制限に肥大化しないよう、5MBを超えたら1世代だけ残して切り替える
  try {
    if (fs.statSync(logPath).size > 5 * 1024 * 1024) fs.renameSync(logPath, logPath + '.1');
  } catch (e) { /* ファイル未作成は無視 */ }
  fs.appendFile(logPath, line, () => {});
  res.json({ ok: true });
});

// POST /api/feedback — フィードバック受信 → LINE Push送信
app.post('/api/feedback', async (req, res) => {
  const { message } = req.body;
  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  const token  = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const userId = process.env.LINE_USER_ID;
  if (!token || !userId) {
    console.error('LINE credentials not set');
    return res.status(500).json({ error: 'LINE not configured' });
  }

  const now = new Date().toLocaleString('ja-JP', {
    timeZone: 'Asia/Singapore',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });

  const lineMessage = `📨 フィードバックが届きました\n\n${message.trim()}\n\n🕐 ${now} (SGT)`;

  try {
    const response = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        to: userId,
        messages: [{ type: 'text', text: lineMessage }],
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error('LINE push error:', err);
      return res.status(500).json({ error: 'LINE push failed' });
    }

    console.log(`📨 フィードバック送信完了 (${now})`);
    res.json({ ok: true });
  } catch (e) {
    console.error('LINE push exception:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────
// LINE Bot ヘルパー
// ─────────────────────────────────────────────

const LINE_GUIDE_MESSAGE = {
  type: 'flex',
  altText: '📋 SG在住Navi｜イベント投稿の使い方',
  contents: {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#FDF0E6',
      paddingAll: '16px',
      contents: [
        { type: 'text', text: '🌴 SG在住Navi', weight: 'bold', size: 'lg', color: '#C8804A' },
        { type: 'text', text: 'イベント投稿ボット（SG / BKK / SYD）', size: 'sm', color: '#6B5E52', margin: 'xs' },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'md',
      paddingAll: '16px',
      contents: [
        {
          type: 'text',
          text: 'SG・BKK・SYDの週末おでかけ情報を投稿しよう。承認されるとアプリに掲載されます✨\n\n都市を指定するには #sg / #bkk / #syd を付けてください（省略時はSG）。',
          size: 'sm',
          wrap: true,
          color: '#2C2420',
        },
        { type: 'separator', margin: 'md' },
        { type: 'text', text: '📝 投稿の方法', weight: 'bold', size: 'sm', color: '#2C2420', margin: 'md' },
        {
          type: 'box',
          layout: 'vertical',
          spacing: 'sm',
          margin: 'sm',
          contents: [
            {
              type: 'box', layout: 'horizontal', spacing: 'sm',
              contents: [
                { type: 'text', text: '①', size: 'sm', color: '#C8804A', flex: 0 },
                { type: 'text', text: 'URLを送る\nイベントやお店の公式サイト・Instagram等のURLを貼るだけ。AIが自動で情報を読み取ります。', size: 'xs', wrap: true, color: '#2C2420' },
              ],
            },
            {
              type: 'box', layout: 'horizontal', spacing: 'sm',
              contents: [
                { type: 'text', text: '②', size: 'sm', color: '#C8804A', flex: 0 },
                { type: 'text', text: '写真を送る → URLや説明を続けて送る\n写真送信後10分以内にテキストを送ってください。', size: 'xs', wrap: true, color: '#2C2420' },
              ],
            },
          ],
        },
        { type: 'separator', margin: 'md' },
        { type: 'text', text: '📌 投稿できる情報', weight: 'bold', size: 'sm', color: '#2C2420', margin: 'md' },
        {
          type: 'text',
          text: '🗺 イベント・展示・体験\n🍽 グルメ・カフェ・新店情報\n🏷 セール・割引情報',
          size: 'xs',
          wrap: true,
          color: '#6B5E52',
          margin: 'sm',
        },
      ],
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#EDF4F1',
      paddingAll: '12px',
      contents: [{
        type: 'text',
        text: '管理者が確認・承認するとアプリに反映されます',
        size: 'xs',
        color: '#6E9E88',
        align: 'center',
        wrap: true,
      }],
    },
  },
};

// 画像メッセージ受信後のテキスト待ち状態を管理（10分でタイムアウト）
const lineUserSessions = new Map();

function cleanLineUserSessions() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [uid, s] of lineUserSessions) {
    if (s.timestamp < cutoff) lineUserSessions.delete(uid);
  }
}

function detectCity(text) {
  if (/#bkk\b|バンコク|bangkok/i.test(text)) return 'bkk';
  if (/#syd\b|シドニー|sydney/i.test(text)) return 'syd';
  return 'sg';
}

async function downloadLineImage(messageId) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`LINE image download failed: ${res.status}`);
  const mediaType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
  const buf = await res.arrayBuffer();
  return { base64: Buffer.from(buf).toString('base64'), mediaType };
}

async function fetchWebContent(url) {
  try {
    const res = await axios.get(url, {
      timeout: 10000,
      responseType: 'text',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; sg-weekend-bot/1.0)' },
    });
    const html = String(res.data);
    const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
                 || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const ogImage = ogMatch ? ogMatch[1] : null;
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 6000);
    return { text, ogImage };
  } catch (_) {
    return { text: '', ogImage: null };
  }
}

async function generateEventDraft(image, userText, webContent, city = 'sg') {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');

  const cityConf = CITIES[city] || CITIES.sg;
  const today = new Date().toLocaleString('sv-SE', { timeZone: cityConf.timezone }).slice(0, 10);

  const areaGuide = {
    sg:  'Central / East / West / North / North-East / Island-wide',
    bkk: 'Sukhumvit / Silom / Siam / Riverside / Old Town / City-wide',
    syd: 'CBD / Inner West / Eastern Suburbs / North Shore / Western Sydney / City-wide',
  }[city] || 'Central / City-wide';

  const userContent = [];

  if (image) {
    userContent.push({
      type: 'image',
      source: { type: 'base64', media_type: image.mediaType, data: image.base64 },
    });
  }

  const parts = [`今日の日付（${cityConf.nameJa}時間）: ${today}`];
  if (userText) parts.push(`ユーザーのメモ:\n${userText}`);
  if (webContent) parts.push(`取得したWebコンテンツ:\n${webContent}`);
  userContent.push({ type: 'text', text: parts.join('\n\n') });

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      system: `あなたは${cityConf.nameJa}在住の日本人向けおでかけアプリ「SG在住Navi」のイベント登録アシスタントです。
提供された情報（画像・メモ・Webコンテンツ）をもとに create_event ツールを使いイベント情報を1件生成してください。

生成ルール:
- store: 施設・店舗・イベント名（固有名詞は英語のまま）
- type: "event"（体験・展示・公演・教育）/ "gourmet"（飲食・カフェ）/ "sale"（セール・割引）/ "opening"（グランドオープン）
- emoji: 内容を表す絵文字1文字
- who: ["family","couple","solo","group"] から1つ以上
- age: ["all","baby","preschool","school"] から1つ以上
- style: ["beginner","resident"] から1つ以上（beginner=観光客向け, resident=在住者向け）
- major_score: 1〜5（${cityConf.nameJa}在住日本人にとっての魅力度）
- content: 150〜200文字の日本語説明文
- tips: 日本語ヒント2〜3点の配列（各26文字以内）
- period: "M/D〜M/D" 形式（単日なら "M/D"）
- start_date / end_date: "YYYY-MM-DD"（不明なら今日から1ヶ月後を end_date に）
- location: エリア名（${areaGuide} のいずれか。住所は入れない）
- area: location と同じ値
- url: ソースURL（不明なら ""）`,
      messages: [{ role: 'user', content: userContent }],
      tools: [{
        name: 'create_event',
        description: 'イベント情報を1件生成する',
        input_schema: {
          type: 'object',
          required: ['store', 'type', 'emoji', 'who', 'age', 'style', 'major_score', 'content', 'tips', 'period', 'start_date', 'end_date', 'location', 'area'],
          properties: {
            store:      { type: 'string' },
            type:       { type: 'string', enum: ['event', 'gourmet', 'sale', 'opening'] },
            emoji:      { type: 'string' },
            who:        { type: 'array', items: { type: 'string' } },
            age:        { type: 'array', items: { type: 'string' } },
            style:      { type: 'array', items: { type: 'string' } },
            major_score: { type: 'number' },
            content:    { type: 'string' },
            tips:       { type: 'array', items: { type: 'string' } },
            period:     { type: 'string' },
            start_date: { type: 'string' },
            end_date:   { type: 'string' },
            location:   { type: 'string' },
            area:       { type: 'string' },
            url:        { type: 'string' },
          },
        },
      }],
      tool_choice: { type: 'tool', name: 'create_event' },
    }),
  });

  if (!res.ok) throw new Error(`Anthropic API error: ${await res.text()}`);
  const data = await res.json();
  const toolUse = data.content?.find(b => b.type === 'tool_use' && b.name === 'create_event');
  if (!toolUse) throw new Error('create_event tool not called');
  return toolUse.input;
}

function savePendingEvent(draft, submittedBy, city = 'sg') {
  const pp = pendingPath(city);
  const pending = JSON.parse(fs.readFileSync(pp, 'utf8'));
  const id = `pending_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  pending.push({ id, event: draft, submittedBy, city, createdAt: new Date().toISOString(), status: 'pending' });
  fs.writeFileSync(pp, JSON.stringify(pending, null, 2), 'utf8');
  return id;
}

async function sendLinePush(userId, messages) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to: userId, messages }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`[LINE push] ${res.status} ${res.statusText} — ${body}`);
    throw new Error(`LINE push failed: ${res.status} ${body}`);
  }
}

async function replyLine(replyToken, messages) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ replyToken, messages }),
  });
}

function buildEventFlexMessage(pendingId, event, city = 'sg') {
  const whoMap  = { family: '👨‍👩‍👧家族', couple: '👫CP', solo: '🧑単身', group: '👥グループ' };
  const typeMap = { event: '🗺イベント', gourmet: '🍽グルメ', sale: '🏷セール', other: '✨その他' };
  const cityFlag = { sg: '🇸🇬', bkk: '🇹🇭', syd: '🇦🇺' }[city] || '';
  const whoText  = (event.who  || []).map(w => whoMap[w]  || w).join(' ');
  const typeText = typeMap[event.type] || event.type;
  const preview  = (event.content || '').slice(0, 120) + ((event.content || '').length > 120 ? '…' : '');

  // LINE requires absolute HTTPS URLs for images
  const hasImage = !!(event.image && /^https:\/\//i.test(event.image));

  return {
    type: 'flex',
    altText: `📋 確認: ${cityFlag} ${event.emoji} ${event.store}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      ...(hasImage ? {
        hero: {
          type: 'image',
          url: event.image,
          size: 'full',
          aspectRatio: '20:9',
          aspectMode: 'cover',
        },
      } : {}),
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#FDF0E6',
        paddingAll: '12px',
        contents: [{
          type: 'text',
          text: `${cityFlag} ${event.emoji} ${event.store}`,
          weight: 'bold',
          size: 'md',
          wrap: true,
          color: '#2C2420',
        }],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '12px',
        contents: [
          { type: 'text', text: `${typeText}　${whoText}　⭐${event.major_score}`, size: 'xs', color: '#6B5E52', wrap: true },
          { type: 'text', text: `📅 ${event.period || ''}　📍 ${event.area || ''}`, size: 'xs', color: '#6B5E52', wrap: true },
          { type: 'text', text: hasImage ? '🖼️ 画像あり' : '🚫 画像なし', size: 'xxs', color: hasImage ? '#6E9E88' : '#C4705A', margin: 'xs' },
          { type: 'separator', margin: 'sm' },
          { type: 'text', text: preview, size: 'xs', wrap: true, color: '#2C2420' },
          ...(event.tips?.length ? [{
            type: 'text',
            text: '💡 ' + event.tips.slice(0, 2).join(' / '),
            size: 'xxs',
            wrap: true,
            color: '#6E9E88',
            margin: 'sm',
          }] : []),
        ],
      },
      footer: {
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        paddingAll: '12px',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#6E9E88',
            height: 'sm',
            flex: 3,
            action: { type: 'postback', label: '✅ 承認して追加', data: `action=approve_event&id=${pendingId}&city=${city}` },
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            flex: 2,
            action: { type: 'postback', label: '❌ キャンセル', data: `action=reject_event&id=${pendingId}&city=${city}` },
          },
        ],
      },
    },
  };
}

function buildDeleteConfirmFlexMessage(keyword, targets, city = 'sg') {
  const cityFlag = { sg: '🇸🇬', bkk: '🇹🇭', syd: '🇦🇺' }[city] || '';
  const list = targets.slice(0, 5).map(e => `・${e.emoji ?? ''} ${e.store}`).join('\n');
  const more = targets.length > 5 ? `\n…他 ${targets.length - 5} 件` : '';
  return {
    type: 'flex',
    altText: `🗑️ 削除確認: 「${keyword}」(${targets.length}件)`,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#FDF0E6',
        paddingAll: '12px',
        contents: [{
          type: 'text',
          text: `🗑️ 本当に削除しますか？${cityFlag ? ` [${cityFlag} ${city.toUpperCase()}]` : ''}`,
          weight: 'bold',
          size: 'md',
          color: '#C4705A',
        }],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '12px',
        contents: [
          { type: 'text', text: `キーワード: 「${keyword}」`, size: 'sm', color: '#6B5E52' },
          { type: 'text', text: `該当: ${targets.length}件`, size: 'sm', color: '#6B5E52' },
          { type: 'separator', margin: 'sm' },
          { type: 'text', text: list + more, size: 'xs', wrap: true, color: '#2C2420' },
        ],
      },
      footer: {
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        paddingAll: '12px',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#C4705A',
            height: 'sm',
            flex: 3,
            action: { type: 'postback', label: '🗑️ 削除する', data: `action=delete_confirm&keyword=${encodeURIComponent(keyword)}&city=${city}` },
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            flex: 2,
            action: { type: 'postback', label: 'キャンセル', data: `action=delete_cancel` },
          },
        ],
      },
    },
  };
}

// POST /api/line-webhook — LINE Botメッセージ受信・イベント手動追加・承認フロー
app.post('/api/line-webhook', async (req, res) => {
  res.sendStatus(200); // LINE APIへ即座に応答

  const adminUserId = process.env.LINE_USER_ID;
  const lineEvents  = req.body.events || [];

  for (const ev of lineEvents) {
    const userId = ev.source?.userId;
    if (!userId) continue;

    try {
      // ─── 友達追加・ブロック解除 ──────────────────────────────
      if (ev.type === 'follow') {
        await replyLine(ev.replyToken, [
          { type: 'text', text: 'フォローありがとうございます！🙌' },
          LINE_GUIDE_MESSAGE,
        ]);
        continue;
      }

      // ─── 画像メッセージ（誰でも送信可）─────────────────────
      if (ev.type === 'message' && ev.message?.type === 'image') {
        cleanLineUserSessions();
        lineUserSessions.set(userId, { imageMessageId: ev.message.id, timestamp: Date.now(), city: 'sg' });
        await replyLine(ev.replyToken, [{
          type: 'text',
          text: '📸 写真を受け取りました！\nURLや補足説明を続けて送ってください（10分以内）。\n\n都市を指定するには #sg / #bkk / #syd を付けてください（省略時はSG）。\n\n例:\nhttps://... イベント名や補足メモ #bkk',
        }]);
        continue;
      }

      // ─── テキストメッセージ（誰でも送信可）──────────────────
      if (ev.type === 'message' && ev.message?.type === 'text') {
        cleanLineUserSessions();
        const text     = ev.message.text.trim();
        const urlMatch = text.match(/https?:\/\/[^\s]+/);
        const url      = urlMatch ? urlMatch[0] : null;
        const session  = lineUserSessions.get(userId);
        const city     = detectCity(text) || session?.city || 'sg';

        // ─── 削除コマンド（管理者のみ）────────────────────────
        if (text.includes('削除') && userId === adminUserId) {
          const keyword = text.replace(/削除/g, '').replace(/#sg\b|#bkk\b|#syd\b/gi, '').trim();
          if (keyword) {
            const allEvents = JSON.parse(fs.readFileSync(eventsPath(city), 'utf8'));
            const lower = keyword.toLowerCase();
            const targets = allEvents.filter(e => e.store?.toLowerCase().includes(lower));
            if (targets.length === 0) {
              await replyLine(ev.replyToken, [{
                type: 'text',
                text: `❌ 「${keyword}」に一致するイベントが見つかりませんでした。`,
              }]);
            } else {
              await replyLine(ev.replyToken, [buildDeleteConfirmFlexMessage(keyword, targets, city)]);
            }
            continue;
          }
        }

        if (!url && !session) {
          await replyLine(ev.replyToken, [LINE_GUIDE_MESSAGE]);
          continue;
        }

        // 処理中を即時通知（replyToken は一度だけ使用）
        await replyLine(ev.replyToken, [{
          type: 'text',
          text: '⏳ イベント情報を生成中です…（30秒ほどお待ちください）',
        }]);
        if (session) lineUserSessions.delete(userId);

        // 非同期処理 → 投稿者に確認、管理者に承認Flexを push
        (async () => {
          let image = null;
          if (session?.imageMessageId) {
            try { image = await downloadLineImage(session.imageMessageId); } catch (_) {}
          }
          const { text: webContent, ogImage } = url ? await fetchWebContent(url) : { text: '', ogImage: null };
          const draft      = await generateEventDraft(image, text, webContent, city);
          draft.image      = ogImage || null;
          draft.city        = city;
          draft.fetched_at  = new Date().toISOString();
          const pendingId  = savePendingEvent(draft, userId, city);

          const cityFlag = { sg: '🇸🇬', bkk: '🇹🇭', syd: '🇦🇺' }[city] || '';

          // 投稿者に完了通知
          await sendLinePush(userId, [{
            type: 'text',
            text: `✅ ${cityFlag}「${draft.emoji} ${draft.store}」の情報を管理者に送りました。承認されるとアプリに追加されます。`,
          }]);

          // 管理者に承認用 Flex Message を送信
          if (adminUserId && adminUserId !== userId) {
            await sendLinePush(adminUserId, [
              { type: 'text', text: `📨 ${cityFlag} 新しいイベント投稿が届きました。確認して承認してください：` },
              buildEventFlexMessage(pendingId, draft, city),
            ]);
          } else {
            // 管理者自身が投稿した場合は承認Flexも自分宛に送信
            await sendLinePush(userId, [
              { type: 'text', text: `✅ ${cityFlag} イベント情報を作成しました。確認して承認してください：` },
              buildEventFlexMessage(pendingId, draft, city),
            ]);
          }
        })().catch(async e => {
          console.error('Event generation error:', e.message);
          await sendLinePush(userId, [{ type: 'text', text: `❌ エラーが発生しました:\n${e.message}` }]);
        });
        continue;
      }

      // ─── ポストバック（承認 / キャンセル）管理者のみ ────────
      if (ev.type === 'postback') {
        if (userId !== adminUserId) continue; // 管理者のみ承認可能

        const params    = new URLSearchParams(ev.postback.data);
        const action    = params.get('action');
        const pendingId = params.get('id');
        const pbCity    = params.get('city') || 'sg';

        // ─── イベント削除確認 ────────────────────────────────
        if (action === 'delete_confirm') {
          const keyword  = decodeURIComponent(params.get('keyword') || '');
          const lower    = keyword.toLowerCase();
          const ep       = eventsPath(pbCity);
          const allEvents = JSON.parse(fs.readFileSync(ep, 'utf8'));
          const targets  = allEvents.filter(e => e.store?.toLowerCase().includes(lower));
          if (targets.length === 0) {
            await replyLine(ev.replyToken, [{ type: 'text', text: `❌ 「${keyword}」に一致するイベントがすでに存在しません。` }]);
          } else {
            const remaining = allEvents.filter(e => !e.store?.toLowerCase().includes(lower));
            fs.writeFileSync(ep, JSON.stringify(remaining, null, 2), 'utf8');
            const names = targets.map(e => `・${e.emoji ?? ''} ${e.store}`).join('\n');
            console.log(`🗑️ イベント削除 [${pbCity}]: ${targets.map(e => e.store).join(', ')}`);
            await replyLine(ev.replyToken, [{ type: 'text', text: `🗑️ 削除しました（${targets.length}件）:\n${names}` }]);
          }
          continue;
        }

        if (action === 'delete_cancel') {
          await replyLine(ev.replyToken, [{ type: 'text', text: '↩️ 削除をキャンセルしました。' }]);
          continue;
        }

        const pp      = pendingPath(pbCity);
        const pending = JSON.parse(fs.readFileSync(pp, 'utf8'));
        const target  = pending.find(e => e.id === pendingId);
        if (!target) continue;

        const filtered = pending.filter(e => e.id !== pendingId);
        const targetCity = target.city || pbCity;

        if (action === 'approve_event') {
          const ep        = eventsPath(targetCity);
          const allEvents = JSON.parse(fs.readFileSync(ep, 'utf8'));
          const newEvent = {
            id: `e_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            ...target.event,
            city: targetCity,
          };
          allEvents.push(newEvent);
          fs.writeFileSync(ep, JSON.stringify(allEvents, null, 2), 'utf8');
          fs.writeFileSync(pp, JSON.stringify(filtered, null, 2), 'utf8');
          console.log(`✅ 手動イベント追加 [${targetCity}]: ${target.event.store} (${newEvent.id})`);
          await replyLine(ev.replyToken, [{ type: 'text', text: `✅ 「${target.event.emoji} ${target.event.store}」を追加しました！` }]);

          // 投稿者（管理者以外）に承認通知
          const submitterUserId = target.submittedBy;
          if (submitterUserId && submitterUserId !== adminUserId) {
            await sendLinePush(submitterUserId, [{
              type: 'text',
              text: `🎉 「${target.event.emoji} ${target.event.store}」がアプリに追加されました！ありがとうございます。`,
            }]);
          }

        } else if (action === 'reject_event') {
          fs.writeFileSync(pp, JSON.stringify(filtered, null, 2), 'utf8');
          await replyLine(ev.replyToken, [{ type: 'text', text: '❌ キャンセルしました。' }]);
        }
      }
    } catch (e) {
      console.error('LINE webhook error:', e.message);
    }
  }
});

// ─────────────────────────────────────────────
// PUSH NOTIFICATIONS
// ─────────────────────────────────────────────
app.get('/api/vapid-public-key', (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

app.post('/api/push-subscribe', async (req, res) => {
  const { subscription } = req.body;
  if (!subscription?.endpoint) return res.status(400).json({ error: 'invalid' });
  await withFileLock(PUSH_SUBS_PATH, () => {
    const subs = loadPushSubs();
    const idx = subs.findIndex(s => s.endpoint === subscription.endpoint);
    if (idx >= 0) subs[idx] = subscription;
    else subs.push(subscription);
    savePushSubs(subs);
  });
  res.json({ ok: true });
});

app.delete('/api/push-subscribe', async (req, res) => {
  const { endpoint } = req.body;
  await withFileLock(PUSH_SUBS_PATH, () => {
    savePushSubs(loadPushSubs().filter(s => s.endpoint !== endpoint));
  });
  res.json({ ok: true });
});

// ─── iOS（APNs）向け購読登録・解除（既存Web Pushエンドポイントとは完全に分離） ───
app.post('/api/push-subscribe-ios', async (req, res) => {
  const { deviceToken } = req.body;
  if (!deviceToken) return res.status(400).json({ error: 'invalid' });
  await withFileLock(PUSH_SUBS_PATH, () => {
    const subs = loadPushSubs();
    const idx = subs.findIndex(s => s.platform === 'ios' && s.deviceToken === deviceToken);
    const entry = { platform: 'ios', deviceToken, registeredAt: new Date().toISOString() };
    if (idx >= 0) subs[idx] = entry;
    else subs.push(entry);
    savePushSubs(subs);
  });
  res.json({ ok: true });
});

app.delete('/api/push-subscribe-ios', async (req, res) => {
  const { deviceToken } = req.body;
  await withFileLock(PUSH_SUBS_PATH, () => {
    savePushSubs(loadPushSubs().filter(s => !(s.platform === 'ios' && s.deviceToken === deviceToken)));
  });
  res.json({ ok: true });
});

// 「今日は何の日通知」用: その日のholiday-sg/festival該当項目を1件だけ返す（無ければnull）。
// 対象はconfirmed!==falseのみ（日付未確定の項目を誤通知しないため）。holiday-sgをfestivalより優先、
// 同カテゴリ内で複数該当する場合はcalendar-events.json内の記載順で先頭を採用する。
function getTodayCalendarNotification(cityKey = 'sg') {
  const cityConf = CITIES[cityKey] || CITIES.sg;
  const today = new Date().toLocaleString('sv-SE', { timeZone: cityConf.timezone }).slice(0, 10);
  let items;
  try {
    items = JSON.parse(fs.readFileSync(calendarEventsPath(cityKey), 'utf8')).items || [];
  } catch (e) {
    return null;
  }
  const candidates = items.filter(it => {
    if (it.category !== 'holiday-sg' && it.category !== 'festival') return false;
    if (it.confirmed === false) return false;
    // 複数日にまたがる行事も、通知するのは初日だけ(期間中の毎日は送らない)
    return it.date === today;
  });
  if (candidates.length === 0) return null;
  const holidaySg = candidates.find(it => it.category === 'holiday-sg');
  return holidaySg || candidates[0];
}

// カルーセルのトリビア用: プッシュ通知(初日だけ)と違い、期間中(date〜endDate)のどこかの日にマッチさせる。
// 「見た」記録はit.date(開始日=その回を一意に表す値)で付けるため、期間中のどこかで1回見れば、
// その後その期間中に再度開いても出ない(日付そのものではなく行事の開始日をキーにする)。
function getCalendarTriviaItemForToday(cityKey = 'sg') {
  const cityConf = CITIES[cityKey] || CITIES.sg;
  const today = new Date().toLocaleString('sv-SE', { timeZone: cityConf.timezone }).slice(0, 10);
  let items;
  try {
    items = JSON.parse(fs.readFileSync(calendarEventsPath(cityKey), 'utf8')).items || [];
  } catch (e) {
    return null;
  }
  const candidates = items.filter(it => {
    if (it.category !== 'holiday-sg' && it.category !== 'festival') return false;
    if (it.confirmed === false) return false;
    const start = it.date;
    const end = it.endDate || it.date;
    return start <= today && today <= end;
  });
  if (candidates.length === 0) return null;
  const holidaySg = candidates.find(it => it.category === 'holiday-sg');
  return holidaySg || candidates[0];
}

// 祝日・行事の文化的な背景解説(設計書263)。手書きのコンテンツのため data/ 外(git管理対象)。
// 画像はUnsplashのURLをそのまま保存するため、専用の静的配信ルートは不要。
const CALENDAR_TRIVIA_PATH = path.join(__dirname, 'content', 'calendar-trivia.json');

// GET /api/calendar-trivia?city=sg — 今日(SGT)該当するholiday-sg/festivalにtriviaKeyがあれば、その解説を返す
// GET /api/calendar-trivia?key=<triviaKey>&date=<YYYY-MM-DD> — 振り返り用の明示指定。dateが今日(SGT)以前かつ、
//   calendar-events.json内でそのtriviaKeyに対応する項目のいずれかの日付と一致する時だけ返す(ズル見え防止)。
// GET /api/calendar-trivia?key=<triviaKey>&preview=1 — 開発確認用(Web版の?trivia=クエリから使用、requireAdminSecret等は無いが
//   triviaKeyを知らないと使えず、未来の内容も見られる。What'sNewの?whatsnew=と同じ位置づけの確認用バイパス)。日付検証は行わない。
// どちらの形式でも、該当が無ければ { entry: null }（常に200）
app.get('/api/calendar-trivia', (req, res) => {
  const cityKey = req.query.city || 'sg';
  try {
    const trivia = JSON.parse(fs.readFileSync(CALENDAR_TRIVIA_PATH, 'utf8'));
    const entries = (trivia && trivia.entries) || {};
    const cityConf = CITIES[cityKey] || CITIES.sg;
    const todayStr = new Date().toLocaleString('sv-SE', { timeZone: cityConf.timezone }).slice(0, 10);

    const explicitKey = typeof req.query.key === 'string' ? req.query.key : '';
    if (explicitKey && req.query.preview === '1') {
      const content = entries[explicitKey];
      if (!content) return res.json({ entry: null });
      let items = [];
      try {
        items = JSON.parse(fs.readFileSync(calendarEventsPath(cityKey), 'utf8')).items || [];
      } catch (e) { items = []; }
      const item = items.find(it => it.triviaKey === explicitKey);
      if (!item) return res.json({ entry: null });
      return res.json({ entry: { name: item.name, pages: content.pages }, dateKey: todayStr });
    }
    if (explicitKey) {
      const explicitDate = typeof req.query.date === 'string' ? req.query.date : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(explicitDate) || explicitDate > todayStr) {
        return res.json({ entry: null });
      }
      let items = [];
      try {
        items = JSON.parse(fs.readFileSync(calendarEventsPath(cityKey), 'utf8')).items || [];
      } catch (e) { items = []; }
      const matches = items.some(it => it.triviaKey === explicitKey && it.date === explicitDate);
      if (!matches) return res.json({ entry: null });
      const content = entries[explicitKey];
      if (!content) return res.json({ entry: null });
      const item = items.find(it => it.triviaKey === explicitKey && it.date === explicitDate);
      return res.json({ entry: { name: item.name, pages: content.pages }, dateKey: explicitDate });
    }

    // 明示指定が無い場合: 今日の該当行事を自動判定(プッシュ通知と違い期間中はどの日でもマッチする)
    const todayItem = getCalendarTriviaItemForToday(cityKey);
    if (!todayItem || !todayItem.triviaKey) return res.json({ entry: null });
    const content = entries[todayItem.triviaKey];
    if (!content) return res.json({ entry: null });
    // dateKeyは今日の日付ではなく行事の開始日(=その回を一意に表す値)にする。
    // 期間中のどこかで1回見れば、同じ期間中は再表示されない(日付ごとに毎回出ないようにするため)
    res.json({ entry: { name: todayItem.name, pages: content.pages }, dateKey: todayItem.date });
  } catch (e) {
    res.json({ entry: null });
  }
});

const MONTH_TRIVIA_PATH = path.join(__dirname, 'content', 'month-trivia.json');

// GET /api/month-trivia?city=sg — 今月の紹介カード(4ページ、設計書263の拡張)を返す。月の最初にアプリを開いた時に1回表示する用途。
//   月の1〜3日目だけ返し、4日目以降は{entry:null}(「今月になりました」が月末近くに出ると間延びするため、見逃したら次の月まで待つ)。
// GET /api/month-trivia?city=sg&month=<1-12> — Web版の確認用クエリ(?month=)。1〜3日目の制限は適用せず、常に返す(動作確認用)。
// どちらの形式でも、該当が無ければ { entry: null }（常に200）
app.get('/api/month-trivia', (req, res) => {
  const cityKey = req.query.city || 'sg';
  try {
    const trivia = JSON.parse(fs.readFileSync(MONTH_TRIVIA_PATH, 'utf8'));
    const entries = (trivia && trivia.entries) || {};
    const cityConf = CITIES[cityKey] || CITIES.sg;
    const nowStr = new Date().toLocaleString('sv-SE', { timeZone: cityConf.timezone });
    const monthKey = nowStr.slice(0, 7); // YYYY-MM(見た記録用)

    const previewMonth = typeof req.query.month === 'string' ? req.query.month : '';
    if (previewMonth) {
      const content = entries[previewMonth];
      if (!content) return res.json({ entry: null });
      return res.json({ entry: { name: content.name || `${previewMonth}月`, pages: content.pages }, monthKey });
    }

    const dayOfMonth = Number(nowStr.slice(8, 10));
    if (dayOfMonth > 3) return res.json({ entry: null });
    const monthNum = String(Number(nowStr.slice(5, 7))); // "01"→"1"
    const content = entries[monthNum];
    if (!content) return res.json({ entry: null });
    res.json({ entry: { name: content.name || `${monthNum}月`, pages: content.pages }, monthKey });
  } catch (e) {
    res.json({ entry: null });
  }
});

app.post('/api/notify-events-updated', requireAdminSecret, async (req, res) => {
  const city = req.query.city || 'sg';
  try {
    if (isPushPaused()) {
      console.log('[notify-events-updated] 緊急停止中(data/push-paused)のためプッシュ通知スキップ');
      return res.json({ ok: true, sent: 0, paused: true });
    }
    const todayItem = getTodayCalendarNotification(city);
    if (!todayItem) {
      console.log(`[notify-events-updated] 本日該当する行事なしのためプッシュ通知スキップ (city=${city})`);
      return res.json({ ok: true, sent: 0, skipped: true, reason: 'no-calendar-event-today' });
    }
    const title = `今日は${todayItem.name}です`;
    const body = 'アプリで詳しく見てみましょう。';
    const sent = await sendPushToAll(city, title, body);
    res.json({ ok: true, sent });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────
// INSTAGRAM OEMBED（Meta oEmbed Read 権限が必要 — App Review 通過後に有効化）
// ─────────────────────────────────────────────
/*
const igEmbedCache = new Map();
app.get('/api/ig-embed', async (req, res) => {
  const { shortcode } = req.query;
  if (!shortcode || !/^[A-Za-z0-9_-]+$/.test(shortcode)) return res.status(400).json({ error: 'invalid shortcode' });
  const cached = igEmbedCache.get(shortcode);
  if (cached && Date.now() - cached.cachedAt < 24 * 60 * 60 * 1000) return res.json({ html: cached.html });
  try {
    const accessToken = `${process.env.INSTAGRAM_APP_ID}|${process.env.INSTAGRAM_APP_SECRET}`;
    const resp = await axios.get('https://graph.facebook.com/v25.0/instagram_oembed', {
      params: { url: `https://www.instagram.com/p/${shortcode}/`, hidecaption: true, omitscript: true, access_token: accessToken },
      timeout: 8000,
    });
    igEmbedCache.set(shortcode, { html: resp.data.html, cachedAt: Date.now() });
    res.json({ html: resp.data.html });
  } catch (e) { res.status(500).json({ error: 'oembed failed' }); }
});
*/

// ─────────────────────────────────────────────
// Static HTML pages (about subdomain)
// ─────────────────────────────────────────────
app.get('/api/version', (req, res) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'ios-app', 'package.json'), 'utf8'));
  res.json({ version: pkg.version });
});

app.get('/about', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'about.html'));
});
app.get('/contact', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'contact.html'));
});

// ─────────────────────────────────────────────
// SPA fallback
// ─────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🌴 週末どうする？SG`);
  console.log(`   → http://localhost:${PORT}\n`);
});

'use strict';

// Carte de fidélité dans le téléphone : partie commune et Google Wallet (iPhone : appleWallet.js).
// - Les points, paliers et récompenses restent dans notre base : le téléphone ne fait qu'afficher la carte.
// - Un seul compte émetteur Google pour toute l'installation ; chaque salon publie SON design (wallet_designs).
// - Rien n'est appelé pendant un encaissement. startWalletSync() compare, toutes les 10 s, les points de la base
//   avec ceux envoyés à Google et ne met à jour que les cartes qui ont changé. Google en panne : on réessaie plus tard.
// - Sans GOOGLE_WALLET_ISSUER_ID / GOOGLE_WALLET_KEY, tout est désactivé (aucun bouton chez les clients, aucun appel).

const crypto = require('crypto');
const { pool } = require('../db');
const { readEnv } = require('./config');
const LC = require('./loyaltyCards');

const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
// Adresses de Google ; GOOGLE_WALLET_API_BASE ne sert qu'aux tests automatiques (faux serveur).
const apiBase = () => (readEnv('GOOGLE_WALLET_API_BASE') || 'https://walletobjects.googleapis.com') + '/walletobjects/v1';
const tokenUrl = () => (readEnv('GOOGLE_WALLET_API_BASE') ? readEnv('GOOGLE_WALLET_API_BASE') + '/token' : 'https://oauth2.googleapis.com/token');

let cachedConf, cachedRaw;
/** { issuer, email, key } ou null. La clé (compte de service) est le JSON de Google, tel quel ou en base64. */
function googleConfig() {
  const issuer = readEnv('GOOGLE_WALLET_ISSUER_ID'), raw = readEnv('GOOGLE_WALLET_KEY');
  if (!/^\d+$/.test(issuer) || !raw) return null;
  if (cachedRaw === issuer + raw) return cachedConf;
  cachedRaw = issuer + raw; cachedConf = null;
  try {
    const j = JSON.parse(raw[0] === '{' ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    crypto.createPrivateKey(j.private_key);
    if (!j.client_email) throw new Error('client_email absent');
    cachedConf = { issuer, email: j.client_email, key: j.private_key };
  } catch (e) { console.error('[wallet] GOOGLE_WALLET_KEY illisible : ' + e.message); }
  return cachedConf;
}

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function signJwt(claims, key) {
  const head = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64(claims);
  return head + '.' + crypto.sign('RSA-SHA256', Buffer.from(head), key).toString('base64url');
}

let token = null;
async function accessToken(conf) {
  if (token && token.for === conf.email && token.until > Date.now()) return token.value;
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt({ iss: conf.email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, conf.key);
  const r = await fetch(tokenUrl(), {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString()
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Google refuse la clé (' + r.status + ' ' + (j.error || '') + ')');
  token = { value: j.access_token, for: conf.email, until: Date.now() + (Math.max(120, Number(j.expires_in) || 3600) - 60) * 1000 };
  return token.value;
}

async function google(conf, method, path, body) {
  const r = await fetch(apiBase() + path, {
    method, signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + (await accessToken(conf)), 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (r.ok) return { ok: true };
  if (r.status === 401) token = null;
  const j = await r.json().catch(() => ({}));
  return { ok: false, status: r.status, message: (r.status + ' ' + ((j.error && j.error.message) || '')).slice(0, 250) };
}
/** Met à jour, ou crée si Google ne connaît pas encore cet identifiant. */
async function upsert(conf, kind, id, body, patchExtra) {
  const path = '/' + kind + '/' + encodeURIComponent(id);
  let r = await google(conf, 'PATCH', path, Object.assign({}, body, patchExtra));
  if (!r.ok && r.status === 404) {
    r = await google(conf, 'POST', '/' + kind, Object.assign({ id }, body));
    if (!r.ok && r.status === 409) r = await google(conf, 'PATCH', path, body);
  }
  if (!r.ok) throw new Error('Google : ' + r.message);
}

const classId = (conf, salonId) => conf.issuer + '.salon_' + salonId;
const objectId = (conf, pass) => conf.issuer + '.carte_' + pass.account_id;
const fr = (value) => ({ defaultValue: { language: 'fr-FR', value } });
const image = (d, which, label) => ({ sourceUri: { uri: d.base_url + '/api/wallet/image/' + d.salon_id + '/' + which + '?v=' + d.version }, contentDescription: fr(label) });

function classBody(d) {
  return {
    issuerName: d.title, programName: d.title, reviewStatus: 'UNDER_REVIEW', countryCode: 'FR', hexBackgroundColor: d.color,
    programLogo: image(d, 'logo', 'Logo ' + d.title), heroImage: image(d, 'bandeau', d.title)
  };
}

function objectBody(conf, pass, acc, card) {
  const tiers = card ? card.tiers : [];
  const pts = (n) => n + ' point' + (n > 1 ? 's' : '');
  const ready = card ? LC.availableTiers(card, acc.points) : [];
  // « 7 / 10 » : points / prochain palier ; tous les paliers atteints : les points seuls.
  const next = tiers.map((t) => t.points).filter((n) => n > acc.points).sort((a, b) => a - b)[0];
  const texts = [];
  if (ready.length) texts.push({ id: 'disponible', header: 'Disponible à votre prochain passage', body: ready.map((t) => t.label).join('\n') });
  if (tiers.length) texts.push({ id: 'recompenses', header: 'Récompenses', body: tiers.map((t) => pts(t.points) + ' : ' + t.label).join('\n') });
  return {
    classId: classId(conf, pass.salon_id), state: acc.activated_at ? 'ACTIVE' : 'INACTIVE',
    accountName: acc.client_name, accountId: pass.scan_code.slice(-6),
    loyaltyPoints: { label: 'Points', balance: { string: acc.points + (next ? ' / ' + next : '') } },
    barcode: { type: 'QR_CODE', value: pass.scan_code, alternateText: acc.client_name }, textModulesData: texts
  };
}

const later = (attempts) => new Date(Date.now() + Math.min(3600, 15 * Math.pow(2, attempts)) * 1000).toISOString().slice(0, 19).replace('T', ' ');

const DESIGN_COLS = 'salon_id, enabled, title, color, band, base_url, version, published_at, google_version, google_error, google_attempts, google_next_try';
async function designOf(salonId) {
  const [[d]] = await pool.query('SELECT ' + DESIGN_COLS + ' FROM wallet_designs WHERE salon_id = ?', [salonId]);
  return d || null;
}
/** La carte téléphone est-elle proposée aux clients de ce salon ? (compte Google branché + design publié) */
async function googleAvailable(salonId) {
  if (!googleConfig()) return false;
  const d = await designOf(salonId);
  return Boolean(d && d.enabled);
}

async function syncClass(conf, d) {
  try {
    await upsert(conf, 'loyaltyClass', classId(conf, d.salon_id), classBody(d));
    await pool.query('UPDATE wallet_designs SET google_version = ?, google_error = NULL, google_attempts = 0, google_next_try = NULL WHERE salon_id = ?', [d.version, d.salon_id]);
  } catch (e) {
    await pool.query('UPDATE wallet_designs SET google_error = ?, google_attempts = google_attempts + 1, google_next_try = ? WHERE salon_id = ?',
      [String(e.message).slice(0, 250), later(d.google_attempts), d.salon_id]);
    throw e;
  }
}

async function syncPass(conf, pass, acc, card) {
  await pool.query('UPDATE wallet_passes SET force_sync = 0 WHERE account_id = ?', [pass.account_id]);
  try {
    // Notification sur le téléphone seulement quand les points changent (3 par jour au plus côté Google).
    const notify = pass.google_created && acc.points !== pass.synced_points ? { notifyPreference: 'NOTIFY_ON_UPDATE' } : {};
    await upsert(conf, 'loyaltyObject', objectId(conf, pass), objectBody(conf, pass, acc, card), notify);
    await pool.query('UPDATE wallet_passes SET google_created = 1, synced_points = ?, synced_active = ?, synced_name = ?, attempts = 0, next_try = NULL, last_error = NULL WHERE account_id = ?',
      [acc.points, acc.activated_at ? 1 : 0, acc.client_name, pass.account_id]);
  } catch (e) {
    await pool.query('UPDATE wallet_passes SET force_sync = 1, attempts = attempts + 1, next_try = ?, last_error = ? WHERE account_id = ?',
      [later(pass.attempts), String(e.message).slice(0, 250), pass.account_id]);
    throw e;
  }
}

const digits = (n) => { let s = ''; while (s.length < n) s += crypto.randomInt(10); return s; };
/** Ligne de suivi d'un compte de fidélité (code du QR + lien secret), créée à la première demande. */
async function passFor(account) {
  await pool.query('INSERT IGNORE INTO wallet_passes (account_id, salon_id, scan_code, link_token) VALUES (?, ?, ?, ?)',
    [account.id, account.salon_id, digits(20), crypto.randomBytes(16).toString('hex')]);
  const [[p]] = await pool.query('SELECT * FROM wallet_passes WHERE account_id = ?', [account.id]);
  return p;
}

const fail = (status, message) => Object.assign(new Error(message), { status });
/** Prépare la carte chez Google et renvoie le lien « Ajouter à Google Wallet ». */
async function googleSaveUrl(accountId) {
  const conf = googleConfig();
  const [[acc]] = await pool.query('SELECT id, salon_id, card_id, client_name, points, activated_at FROM loyalty_accounts WHERE id = ?', [accountId]);
  if (!acc || !acc.activated_at) throw fail(404, 'Carte de fidélité introuvable ou désactivée.');
  const d = conf ? await designOf(acc.salon_id) : null;
  if (!d || !d.enabled) throw fail(409, 'La carte sur téléphone n\'est pas encore proposée par ce salon.');
  try {
    if (d.google_version !== d.version) await syncClass(conf, d);
    const card = (await LC.cardsForSalon(acc.salon_id)).find((c) => c.id === acc.card_id);
    const pass = await passFor(acc);
    await syncPass(conf, pass, acc, card);
    const jwt = signJwt({ iss: conf.email, aud: 'google', typ: 'savetowallet', iat: Math.floor(Date.now() / 1000), origins: [d.base_url],
      payload: { loyaltyObjects: [{ id: objectId(conf, pass), classId: classId(conf, acc.salon_id) }] } }, conf.key);
    return 'https://pay.google.com/gp/v/save/' + jwt;
  } catch (e) {
    console.error('[wallet] ' + acc.salon_id + ' : ' + e.message);
    throw fail(502, 'Google Wallet ne répond pas pour le moment. Réessayez dans quelques minutes.');
  }
}

/** Liens à mettre dans l'email d'activation : { walletUrl (Google), walletAppleUrl }, vides si le salon ne propose pas la carte. */
async function emailLinks(salonId, clientKey) {
  const google = await googleAvailable(salonId), apple = await require('./appleWallet').appleAvailable(salonId);
  if (!google && !apple) return {};
  const [[acc]] = await pool.query('SELECT id, salon_id FROM loyalty_accounts WHERE salon_id = ? AND client_key = ? AND activated_at IS NOT NULL ORDER BY updated_at DESC LIMIT 1', [salonId, clientKey]);
  if (!acc) return {};
  const p = await passFor(acc), d = await designOf(salonId);
  return { walletUrl: google ? d.base_url + '/api/wallet/google/' + p.link_token : null, walletAppleUrl: apple ? d.base_url + '/api/wallet/apple/' + p.link_token : null };
}

/** Récompenses modifiées dans Marketing : les cartes déjà ajoutées sont renvoyées. */
async function touchOwner(ownerId) {
  await pool.query('UPDATE wallet_passes p JOIN salons s ON s.id = p.salon_id SET p.force_sync = 1, p.apple_state = IF(p.apple_state IS NULL, NULL, \'\') WHERE s.owner_id = ?', [ownerId]);
}

let running = false;
/** Un passage : designs publiés puis cartes dont les points, le nom ou l'état ont changé. */
async function syncOnce() {
  const conf = googleConfig();
  if (!conf || running) return 0;
  running = true;
  let n = 0;
  try {
    const [designs] = await pool.query('SELECT ' + DESIGN_COLS + ' FROM wallet_designs WHERE enabled = 1 AND google_version <> version AND (google_next_try IS NULL OR google_next_try <= UTC_TIMESTAMP()) LIMIT 20');
    for (const d of designs) { try { await syncClass(conf, d); n++; } catch (e) { console.error('[wallet] design ' + d.salon_id + ' : ' + e.message); } }
    const [rows] = await pool.query(
      `SELECT p.*, la.id AS la_id, la.points, la.client_name, la.activated_at, la.card_id
       FROM wallet_passes p LEFT JOIN loyalty_accounts la ON la.id = p.account_id
       WHERE p.google_created = 1 AND (p.next_try IS NULL OR p.next_try <= UTC_TIMESTAMP())
         AND (p.force_sync = 1 OR la.id IS NULL OR la.points <> p.synced_points OR (la.activated_at IS NOT NULL) <> p.synced_active OR la.client_name <> p.synced_name)
       ORDER BY p.next_try LIMIT 50`);
    const cards = {};
    for (const r of rows) {
      try {
        if (!r.la_id) {   // carte de fidélité supprimée par le salon : grisée dans le téléphone, puis oubliée
          const x = await google(conf, 'PATCH', '/loyaltyObject/' + encodeURIComponent(objectId(conf, r)), { state: 'INACTIVE' });
          if (!x.ok && x.status !== 404) {
            await pool.query('UPDATE wallet_passes SET attempts = attempts + 1, next_try = ?, last_error = ? WHERE account_id = ?', [later(r.attempts), x.message, r.account_id]);
            continue;
          }
          // Encore dans un iPhone : la ligne reste, pour y griser aussi la carte.
          if (r.apple_state !== null) await pool.query('UPDATE wallet_passes SET google_created = 0 WHERE account_id = ?', [r.account_id]);
          else await pool.query('DELETE FROM wallet_passes WHERE account_id = ?', [r.account_id]);
        } else {
          if (!cards[r.salon_id]) cards[r.salon_id] = await LC.cardsForSalon(r.salon_id);
          await syncPass(conf, r, r, cards[r.salon_id].find((c) => c.id === r.card_id));
        }
        n++;
      } catch (e) { console.error('[wallet] carte ' + r.account_id + ' : ' + e.message); }
    }
  } finally { running = false; }
  return n;
}

function startWalletSync() {
  const every = Number(readEnv('WALLET_SYNC_MS')) || 10000;
  const apple = require('./appleWallet');
  setInterval(() => {
    syncOnce().catch((e) => console.error('[wallet] ' + e.message));
    apple.syncApple().catch((e) => console.error('[wallet] ' + e.message));
  }, every).unref();
  console.log('[wallet] Apple Wallet : ' + (apple.appleConfig() ? 'branché (' + apple.appleConfig().passType + ')' : 'non configuré (APPLE_WALLET_PEM)'));
  console.log('[wallet] Google Wallet : ' + (googleConfig() ? 'branché' : 'non configuré (GOOGLE_WALLET_ISSUER_ID / GOOGLE_WALLET_KEY)'));
}

const BANDS = ['plain', 'stripes', 'rays', 'image'];
/** Publie le design d'un salon. logo / bandeau : images déjà préparées par l'écran Marketing (data:image/...;base64). */
async function saveDesign(salonId, body, baseUrl) {
  const title = String(body.title || '').trim();
  if (!title || title.length > 26) throw fail(400, 'Donnez un nom à la carte (26 caractères au plus).');
  if (!/^#[0-9a-f]{6}$/i.test(body.color || '')) throw fail(400, 'Couleur invalide.');
  if (!BANDS.includes(body.band)) throw fail(400, 'Bandeau invalide.');
  const img = (v, max, what) => {
    if (typeof v !== 'string' || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(v)) throw fail(400, what + ' : image manquante ou illisible (PNG ou JPEG).');
    if (v.length > max) throw fail(400, what + ' : image trop lourde.');
    return v;
  };
  const logo = img(body.logo, 1000000, 'Logo'), hero = img(body.hero, 2000000, 'Bandeau');
  // iPhone : images plus petites, toujours en PNG (demandé par Apple).
  const iphone = [['icon', 'Icône iPhone'], ['logo', 'Logo iPhone'], ['strip', 'Bandeau iPhone']].map(([k, what]) => {
    const v = img((body.apple || {})[k], 1600000, what);
    if (!v.startsWith('data:image/png')) throw fail(400, what + ' : PNG attendu.');
    return v;
  });
  await pool.query(
    `INSERT INTO wallet_designs (salon_id, enabled, title, color, band, logo_png, hero_img, base_url, apple_icon, apple_logo, apple_strip) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE enabled = 1, title = VALUES(title), color = VALUES(color), band = VALUES(band), logo_png = VALUES(logo_png), hero_img = VALUES(hero_img),
       base_url = VALUES(base_url), apple_icon = VALUES(apple_icon), apple_logo = VALUES(apple_logo), apple_strip = VALUES(apple_strip), version = version + 1, published_at = NOW(), google_attempts = 0, google_next_try = NULL, google_error = NULL`,
    [salonId, title, body.color.toLowerCase(), body.band, logo, hero, baseUrl, ...iphone]);
}

module.exports = { googleConfig, googleAvailable, googleSaveUrl, emailLinks, passFor, fail, later, designOf, saveDesign, touchOwner, syncOnce, startWalletSync };

'use strict';

// Carte de fidélité dans Apple Wallet (iPhone). Même principe que Google (wallet.js) : les points restent dans notre base.
// - Un seul certificat « Pass Type ID » pour toute l'installation (APPLE_WALLET_PEM) ; chaque salon a son design.
// - L'iPhone s'abonne à nos adresses /api/wallet/apple/v1/... ; quand les points changent, on lui envoie un signal vide
//   (service de notifications d'Apple) et il vient chercher la nouvelle carte. Jamais pendant un encaissement.
// - Sans APPLE_WALLET_PEM, tout est désactivé.

const crypto = require('crypto');
const http2 = require('http2');
const { pool } = require('../db');
const { readEnv } = require('./config');
const LC = require('./loyaltyCards');
const { buildPkpass } = require('./applePkpass');
const W = require('./wallet');

let cachedRaw, cachedConf = null;
/** { cert, chain, key, passType, team } ou null. APPLE_WALLET_PEM : certificat + clé + certificat intermédiaire d'Apple (scripts/apple-wallet.sh). */
function appleConfig() {
  const raw = readEnv('APPLE_WALLET_PEM');
  if (raw !== cachedRaw) {
    cachedRaw = raw; cachedConf = null;
    if (raw) try {
      const pem = raw.includes('-----BEGIN') ? raw : Buffer.from(raw, 'base64').toString('utf8');
      const certs = (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || []).map((c) => new crypto.X509Certificate(c));
      const get = (c, k) => (new RegExp('^' + k + '=(.+)$', 'm').exec(c.subject) || [])[1];
      const cert = certs.find((c) => /^pass\./.test(get(c, 'UID') || ''));
      const keyPem = (/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/.exec(pem) || [])[0];
      if (!cert || !keyPem) throw new Error('certificat « Pass Type ID » ou clé absent');
      const key = crypto.createPrivateKey(keyPem);
      if (!cert.checkPrivateKey(key)) throw new Error('la clé ne correspond pas au certificat');
      const chain = certs.filter((c) => c !== cert);
      if (!chain.some((c) => cert.checkIssued(c))) throw new Error('certificat intermédiaire d\'Apple (WWDR) absent');
      cachedConf = { cert, chain, key, keyPem, passType: get(cert, 'UID'), team: get(cert, 'OU'), expires: new Date(cert.validTo) };
    } catch (e) { console.error('[wallet] APPLE_WALLET_PEM illisible : ' + e.message); }
  }
  return cachedConf && cachedConf.expires > new Date() ? cachedConf : null;
}
/** Date de fin du certificat (même dépassée), pour prévenir dans Marketing. */
function certificateEnd() { appleConfig(); return cachedConf ? cachedConf.expires : null; }

async function appleAvailable(salonId) {
  if (!appleConfig()) return false;
  const [[d]] = await pool.query('SELECT 1 FROM wallet_designs WHERE salon_id = ? AND enabled = 1 AND apple_strip IS NOT NULL', [salonId]);
  return Boolean(d);
}

const rgb = (hex) => 'rgb(' + [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ') + ')';
function passJson(conf, d, pass, acc, card) {
  const tiers = card ? card.tiers : [], pts = (n) => n + ' point' + (n > 1 ? 's' : '');
  const next = tiers.filter((t) => t.points > acc.points).sort((a, b) => a.points - b.points)[0];
  const ready = card ? LC.availableTiers(card, acc.points) : [];
  const light = ['#ffd21f', '#ffffff'].includes(d.color), ink = light ? 'rgb(23, 23, 26)' : 'rgb(255, 255, 255)';
  const secondary = [{ key: 'client', label: 'CLIENT', value: acc.client_name }];
  if (ready.length) secondary.push({ key: 'gain', label: 'DISPONIBLE', value: ready[ready.length - 1].label, textAlignment: 'PKTextAlignmentRight' });
  else if (next) secondary.push({ key: 'gain', label: 'À ' + pts(next.points).toUpperCase(), value: next.label, textAlignment: 'PKTextAlignmentRight' });
  const back = [];
  if (ready.length) back.push({ key: 'disponible', label: 'Disponible à votre prochain passage', value: ready.map((t) => t.label).join('\n') });
  if (tiers.length) back.push({ key: 'recompenses', label: 'Récompenses', value: tiers.map((t) => pts(t.points) + ' : ' + t.label).join('\n') });
  return {
    formatVersion: 1, passTypeIdentifier: conf.passType, teamIdentifier: conf.team, serialNumber: pass.account_id,
    webServiceURL: d.base_url + '/api/wallet/apple', authenticationToken: pass.link_token,
    organizationName: d.title, description: 'Carte de fidélité ' + d.title, logoText: d.title, sharingProhibited: true, voided: !acc.activated_at,
    backgroundColor: rgb(d.color), foregroundColor: ink, labelColor: ink,
    storeCard: {
      headerFields: [{ key: 'points', label: 'POINTS', value: acc.points + (next ? ' / ' + next.points : ''), changeMessage: 'Vos points : %@', textAlignment: 'PKTextAlignmentRight' }],
      secondaryFields: secondary, backFields: back
    },
    barcodes: [{ format: 'PKBarcodeFormatQR', message: pass.scan_code, messageEncoding: 'iso-8859-1', altText: acc.client_name }]
  };
}

const png = (v) => Buffer.from(v.slice(v.indexOf(',') + 1), 'base64');
// Résumé de ce que montre la carte : dès qu'il change, l'iPhone est prévenu.
const STATE = "IF(la.id IS NULL, 'supprimee', CONCAT(la.points, '|', la.activated_at IS NOT NULL, '|', d.version, '|', la.client_name))";
const FROM = 'wallet_passes p JOIN wallet_designs d ON d.salon_id = p.salon_id LEFT JOIN loyalty_accounts la ON la.id = p.account_id';

/** Fichier .pkpass à jour d'une carte. fresh : premier ajout (refusé si le salon ne la propose plus). */
async function pkpassFor(accountId, fresh) {
  const conf = appleConfig();
  const [[r]] = await pool.query(
    `SELECT p.account_id, p.salon_id, p.link_token, p.scan_code, d.enabled, d.title, d.color, d.base_url, d.apple_icon, d.apple_logo, d.apple_strip,
       la.id AS la_id, la.points, la.client_name, la.activated_at, la.card_id, ${STATE} AS state
     FROM ${FROM} WHERE p.account_id = ?`, [accountId]);
  if (!conf || !r || !r.apple_strip || (fresh && !r.enabled)) throw W.fail(409, 'La carte sur téléphone n\'est pas proposée par ce salon pour le moment.');
  if (fresh && !r.activated_at) throw W.fail(404, 'Carte de fidélité introuvable ou désactivée.');
  const acc = r.la_id ? r : { points: 0, client_name: 'Carte supprimée', activated_at: null };
  const card = r.la_id ? (await LC.cardsForSalon(r.salon_id)).find((c) => c.id === r.card_id) : null;
  const icon = png(r.apple_icon), logo = png(r.apple_logo), strip = png(r.apple_strip);
  const file = buildPkpass(passJson(conf, r, r, acc, card), { 'icon.png': icon, 'icon@2x.png': icon, 'icon@3x.png': icon, 'logo.png': logo, 'logo@2x.png': logo, 'strip.png': strip, 'strip@2x.png': strip }, conf);
  // Premier téléchargement seulement : ensuite c'est la synchro qui note l'état, sinon un 2e iPhone ferait oublier le 1er.
  await pool.query('UPDATE wallet_passes SET apple_state = ?, apple_tag = ? WHERE account_id = ? AND apple_state IS NULL', [r.state, Date.now(), accountId]);
  return file;
}

/** Adresse du fichier .pkpass d'un compte de fidélité (bouton de l'espace client). */
async function appleSaveUrl(accountId) {
  const [[acc]] = await pool.query('SELECT id, salon_id, activated_at FROM loyalty_accounts WHERE id = ?', [accountId]);
  if (!acc || !acc.activated_at) throw W.fail(404, 'Carte de fidélité introuvable ou désactivée.');
  if (!(await appleAvailable(acc.salon_id))) throw W.fail(409, 'La carte sur iPhone n\'est pas encore proposée par ce salon.');
  return '/api/wallet/apple/' + (await W.passFor(acc)).link_token;
}

/** Signal vide envoyé aux iPhone : { jeton: code de réponse d'Apple }. */
function push(conf, tokens) {
  return new Promise((resolve, reject) => {
    const s = http2.connect(readEnv('APPLE_WALLET_PUSH_BASE') || 'https://api.push.apple.com', { cert: conf.cert.toString(), key: conf.keyPem });
    const out = {}, stop = setTimeout(() => finish(new Error('Apple ne répond pas')), 10000);
    let left = tokens.length;
    function finish(err) { clearTimeout(stop); s.destroy(); if (err) reject(err); else resolve(out); }
    s.on('error', finish);
    tokens.forEach((t) => {
      const q = s.request({ ':method': 'POST', ':path': '/3/device/' + t, 'apns-topic': conf.passType, 'apns-push-type': 'background', 'apns-priority': '5' });
      let status = 0, body = '';
      q.on('response', (h) => { status = h[':status']; });
      q.on('data', (b) => { body += b; });
      q.on('error', () => {});
      q.on('close', () => { out[t] = { status, body: body.slice(0, 150) }; if (!--left) finish(); });
      q.end('{}');
    });
  });
}

let running = false;
async function syncApple() {
  const conf = appleConfig();
  if (!conf || running) return;
  running = true;
  try {
    // 1. Cartes installées dont le contenu a changé.
    await pool.query(`UPDATE ${FROM} SET p.apple_state = ${STATE}, p.apple_tag = ?, p.apple_push = 1, p.apple_attempts = 0, p.apple_next_try = NULL
      WHERE p.apple_state IS NOT NULL AND NOT (p.apple_state <=> ${STATE}) AND EXISTS (SELECT 1 FROM wallet_apple_devices w WHERE w.account_id = p.account_id)`, [Date.now()]);
    // 2. iPhone à prévenir.
    const [rows] = await pool.query(
      `SELECT p.account_id, p.apple_tag, p.apple_attempts, w.push_token FROM wallet_passes p JOIN wallet_apple_devices w ON w.account_id = p.account_id
       WHERE p.apple_push = 1 AND (p.apple_next_try IS NULL OR p.apple_next_try <= UTC_TIMESTAMP()) ORDER BY p.apple_tag LIMIT 200`);
    if (!rows.length) return;
    let res = {}, down = null;
    try { res = await push(conf, [...new Set(rows.map((r) => r.push_token))]); } catch (e) { down = e.message; }
    const byPass = {};
    rows.forEach((r) => { (byPass[r.account_id] = byPass[r.account_id] || []).push(r); });
    for (const [id, list] of Object.entries(byPass)) {
      let error = down;
      for (const r of list) {
        const x = res[r.push_token] || { status: 0, body: '' };
        // Carte retirée de cet iPhone : on l'oublie.
        if (x.status === 410 || /BadDeviceToken/.test(x.body)) await pool.query('DELETE FROM wallet_apple_devices WHERE push_token = ?', [r.push_token]);
        else if (!down && x.status !== 200) error = 'Apple : ' + x.status + ' ' + x.body;
      }
      if (error) {
        console.error('[wallet] iPhone, carte ' + id + ' : ' + error);
        await pool.query('UPDATE wallet_passes SET apple_attempts = apple_attempts + 1, apple_next_try = ?, apple_error = ? WHERE account_id = ?', [W.later(list[0].apple_attempts), error.slice(0, 250), id]);
      } else await pool.query('UPDATE wallet_passes SET apple_push = 0, apple_attempts = 0, apple_next_try = NULL, apple_error = NULL WHERE account_id = ? AND apple_tag = ?', [id, list[0].apple_tag]);
    }
  } finally { running = false; }
}

module.exports = { appleConfig, certificateEnd, appleAvailable, appleSaveUrl, pkpassFor, syncApple };

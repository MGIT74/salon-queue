// Carte de fidélité dans le téléphone : adresses publiques (images lues par Google, lien envoyé par email).
// Monté AVANT resolveSalon : ni connexion ni salon dans l'adresse. Aucune donnée client n'est renvoyée.
const express = require('express');
const { pool } = require('../db');
const { wrap } = require('../lib/wrap');
const wallet = require('../lib/wallet');
const apple = require('../lib/appleWallet');

const router = express.Router();

router.get('/image/:salonId/:which(logo|bandeau)', wrap(async (req, res) => {
  const col = req.params.which === 'logo' ? 'logo_png' : 'hero_img';
  const [[d]] = await pool.query('SELECT ' + col + ' AS img FROM wallet_designs WHERE salon_id = ?', [req.params.salonId]);
  const m = d && /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(d.img);
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.end(Buffer.from(m[2], 'base64'));
}));

function sorry(res, e) {
  if (!e.status) throw e;
  res.status(e.status).type('html').send('<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Carte de fidélité</title><body style="font-family:system-ui,sans-serif;max-width:420px;margin:18vh auto;padding:0 20px;text-align:center;font-size:17px;line-height:1.5"><h1 style="font-size:22px">Carte de fidélité</h1><p>' + e.message + '</p></body></html>');
}
const gone = () => wallet.fail(404, 'Ce lien n\'est plus valable. Demandez une nouvelle carte à votre salon.');

// Bouton de l'email d'activation : le lien Google est signé au moment du clic.
router.get('/google/:token([0-9a-f]{32})', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const [[p]] = await pool.query('SELECT account_id FROM wallet_passes WHERE link_token = ?', [req.params.token]);
  try {
    if (!p) throw gone();
    return res.redirect(302, await wallet.googleSaveUrl(p.account_id));
  } catch (e) { sorry(res, e); }
}));

/* ---------- iPhone ---------- */
function sendPass(res, file) {
  res.setHeader('Content-Type', 'application/vnd.apple.pkpass');
  res.setHeader('Content-Disposition', 'inline; filename="carte-fidelite.pkpass"');
  res.setHeader('Cache-Control', 'no-store');
  res.end(file);
}
// Bouton de l'espace client et de l'email : le fichier de la carte.
router.get('/apple/:token([0-9a-f]{32})', wrap(async (req, res) => {
  const [[p]] = await pool.query('SELECT account_id FROM wallet_passes WHERE link_token = ?', [req.params.token]);
  try {
    if (!p) throw gone();
    sendPass(res, await apple.pkpassFor(p.account_id, true));
  } catch (e) { sorry(res, e); }
}));

// Adresses appelées par l'iPhone lui-même (format imposé par Apple). La carte s'identifie avec son jeton secret.
async function applePass(req, res, next) {
  try {
    const m = /^ApplePass ([0-9a-f]{32})$/.exec(req.get('authorization') || '');
    const [[p]] = m ? await pool.query('SELECT account_id FROM wallet_passes WHERE account_id = ? AND link_token = ?', [req.params.serial, m[1]]) : [[]];
    if (!p) return res.status(401).end();
    next();
  } catch (e) { next(e); }
}
const REG = '/apple/v1/devices/:device/registrations/:type';
router.post(REG + '/:serial', applePass, wrap(async (req, res) => {
  const token = String((req.body || {}).pushToken || ''), device = req.params.device;
  if (!/^[0-9a-f]{16,200}$/i.test(token) || device.length > 100) return res.status(400).end();
  const [r] = await pool.query('INSERT IGNORE INTO wallet_apple_devices (device_id, account_id, push_token) VALUES (?, ?, ?)', [device, req.params.serial, token]);
  if (!r.affectedRows) await pool.query('UPDATE wallet_apple_devices SET push_token = ? WHERE device_id = ? AND account_id = ?', [token, device, req.params.serial]);
  res.status(r.affectedRows === 1 ? 201 : 200).end();
}));
router.delete(REG + '/:serial', applePass, wrap(async (req, res) => {
  await pool.query('DELETE FROM wallet_apple_devices WHERE device_id = ? AND account_id = ?', [req.params.device, req.params.serial]);
  res.status(200).end();
}));
// Quelles cartes de cet iPhone ont changé depuis la dernière fois ?
router.get(REG, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT p.account_id, p.apple_tag FROM wallet_apple_devices w JOIN wallet_passes p ON p.account_id = w.account_id WHERE w.device_id = ? AND p.apple_tag > ?',
    [req.params.device, Number(req.query.passesUpdatedSince) || 0]);
  if (!rows.length) return res.status(204).end();
  res.json({ serialNumbers: rows.map((r) => r.account_id), lastUpdated: String(Math.max(...rows.map((r) => Number(r.apple_tag)))) });
}));
router.get('/apple/v1/passes/:type/:serial', applePass, wrap(async (req, res) => {
  try { sendPass(res, await apple.pkpassFor(req.params.serial, false)); }
  catch (e) { if (!e.status) throw e; res.status(e.status).end(); }
}));
// Messages d'erreur de l'iPhone : gardés courts dans le journal du serveur.
router.post('/apple/v1/log', (req, res) => {
  const logs = (req.body && Array.isArray(req.body.logs) ? req.body.logs : []).slice(0, 3);
  if (logs.length) console.error('[wallet] iPhone : ' + JSON.stringify(logs).slice(0, 400));
  res.status(200).end();
});

module.exports = router;

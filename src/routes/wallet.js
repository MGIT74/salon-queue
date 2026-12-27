// Carte de fidélité dans le téléphone : adresses publiques (images lues par Google, lien envoyé par email).
// Monté AVANT resolveSalon : ni connexion ni salon dans l'adresse. Aucune donnée client n'est renvoyée.
const express = require('express');
const { pool } = require('../db');
const { wrap } = require('../lib/wrap');
const wallet = require('../lib/wallet');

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

// Bouton de l'email d'activation : le lien Google est signé au moment du clic.
router.get('/google/:token([0-9a-f]{32})', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const [[p]] = await pool.query('SELECT account_id FROM wallet_passes WHERE link_token = ?', [req.params.token]);
  try {
    if (!p) throw Object.assign(new Error('Ce lien n\'est plus valable. Demandez une nouvelle carte à votre salon.'), { status: 404 });
    return res.redirect(302, await wallet.googleSaveUrl(p.account_id));
  } catch (e) {
    if (!e.status) throw e;
    res.status(e.status).type('html').send('<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Carte de fidélité</title><body style="font-family:system-ui,sans-serif;max-width:420px;margin:18vh auto;padding:0 20px;text-align:center;font-size:17px;line-height:1.5"><h1 style="font-size:22px">Carte de fidélité</h1><p>' + e.message + '</p></body></html>');
  }
}));

module.exports = router;

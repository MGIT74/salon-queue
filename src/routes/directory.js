// Annuaire public des salons — utilisé par l'app mobile (écran « Tous les salons »).
// Lecture seule, sans connexion, jamais scopé à un salon : monté AVANT resolveSalon.
// Ne renvoie que des infos déjà publiques (celles de /api/settings/public de chaque salon) :
// nom, slug, logo, photo de connexion, adresse, site. Aucune donnée client ni réglage privé.
const express = require('express');
const { pool } = require('../db');
const { wrap } = require('../lib/wrap');

const router = express.Router();
const KEYS = ['salon_name', 'logo_url', 'login_image_url', 'legal_address', 'salon_website_url'];

router.get('/', wrap(async (req, res) => {
  const [salons] = await pool.query('SELECT id, name, slug FROM salons WHERE active = 1 ORDER BY name');
  const byId = new Map();
  if (salons.length) {
    const [rows] = await pool.query(
      'SELECT salon_id, `key`, value FROM settings WHERE salon_id IN (?) AND `key` IN (?)',
      [salons.map((s) => s.id), KEYS]
    );
    rows.forEach((r) => {
      if (!byId.has(r.salon_id)) byId.set(r.salon_id, {});
      byId.get(r.salon_id)[r.key] = r.value;
    });
  }
  const items = salons.map((s) => {
    const st = byId.get(s.id) || {};
    return {
      slug: s.slug,
      name: st.salon_name || s.name || '',
      logo_url: st.logo_url || null,
      photo_url: st.login_image_url || null,
      address: st.legal_address || '',
      website_url: st.salon_website_url || null,
    };
  });
  // Change rarement : 5 min de cache côté app / proxy.
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ ok: true, items });
}));

module.exports = router;

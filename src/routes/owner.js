const express = require('express');
const { thresholdsFrom, thresholdsForOwner, rewardsFor } = require('../lib/loyaltyRules');
const crypto = require('crypto');
const { pool, utcIso, getOwnerSettings, setOwnerSettings, getSettings, getCaisseLock } = require('../db');
const { slugTaken } = require('../lib/slugs');
const requireAdmin = require('../middleware/auth');
const requireAdminOrBarber = require('../middleware/barberAuth');
const { hashPassword, verifyPassword } = require('../lib/password');
const { sendLoyaltyActivation, sendGiftConfirmation, sendGiftUsed, sendClientSecurityNotice, sendAdminEmailVerification } = require('../lib/mailer');
const { clientKey } = require('../lib/queueMath');
const { compteLink, fallbackOrigin } = require('../lib/safeUrl');
const { isValidEmail, isValidPhone } = require('../lib/contact');
const { logActivity } = require('../lib/activityLog');
const { wrap } = require('../lib/wrap');
const { getPendingRecount } = require('../lib/pendingRecount');
const { withCashLock, HttpError } = require('../lib/cashLock');
const { isBlocked, recordFailure, recordSuccess } = require('../middleware/rateLimiter');
const { verifyOwnerPassword } = require('../middleware/auth');

const { guardPasswordAttempt, failPasswordAttempt, clearPasswordAttempt } = require('../middleware/rateLimiter');
const { zTotalsByBarber } = require('../lib/lineAttribution');
const GC = require('../lib/giftCards');
const router = express.Router();

// --- Salons de la même enseigne (même propriétaire) ----------------------
router.get('/salons', requireAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, name, slug, is_default, active FROM salons WHERE owner_id = ? ORDER BY created_at',
    [req.ownerId]
  );
  res.json({ ok: true, items: rows });
}));

// Ajoute un salon à la même enseigne : hérite automatiquement du même
// mot de passe (le propriétaire), pas besoin d'en définir un nouveau.
router.post('/salons', requireAdmin, wrap(async (req, res) => {
  const { name, slug } = req.body;
  if (!name || !slug) return res.status(400).json({ error: 'Nom et identifiant requis' });
  if (!/^[a-z0-9-]+$/.test(slug)) {
    return res.status(400).json({
      error: "L'identifiant ne doit contenir que des lettres minuscules, chiffres et tirets"
    });
  }

  if (await slugTaken(slug)) return res.status(409).json({ error: 'Cet identifiant est déjà utilisé' });

  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO salons (id, owner_id, name, slug, admin_password) VALUES (?, ?, ?, ?, ?)',
    [id, req.ownerId, name, slug, '']
  );

  // Catalogue de départ, comme pour le premier salon de l'enseigne.
  const services = [
    ['Coupe', 30, 2000, 1], ['Barbe', 15, 1200, 2],
    ['Coupe et barbe', 45, 2800, 3], ['Coupe enfant', 20, 1500, 4]
  ];
  const extras = [
    ['Shampooing', 5, 300, 1], ['Serviette chaude', 10, 800, 2],
    ['Contour / traçage', 5, 500, 3], ['Dégradé américain', 10, 500, 4],
    ['Coloration', 25, 2000, 5], ["Soin barbe à l'huile", 10, 1000, 6]
  ];
  const svcRows = services.map((s) => [crypto.randomUUID(), id, s[0], s[1], s[2], s[3]]);
  const extRows = extras.map((e) => [crypto.randomUUID(), id, e[0], e[1], e[2], e[3]]);

  await pool.query(
    'INSERT INTO services (id, salon_id, name, duration_min, price_cents, sort_order) VALUES ?',
    [svcRows]
  );
  await pool.query(
    'INSERT INTO extras (id, salon_id, name, duration_min, price_cents, sort_order) VALUES ?',
    [extRows]
  );

  const settingsRows = [
    [id, 'notify_before_min', '30'], [id, 'salon_name', name],
    [id, 'smtp_host', ''], [id, 'smtp_port', '587'],
    [id, 'smtp_user', ''], [id, 'smtp_pass', ''], [id, 'smtp_from', '']
  ];
  await pool.query('INSERT INTO settings (salon_id, `key`, value) VALUES ?', [settingsRows]);

  logActivity(req.salon.id, 'salon_create', 'Salon "' + name + '" ajouté à l\'enseigne');
  res.json({ ok: true, item: { id, name, slug } });
}));

router.put('/salons/:id', requireAdmin, wrap(async (req, res) => {
  const [[owned]] = await pool.query(
    'SELECT id FROM salons WHERE id = ? AND owner_id = ?', [req.params.id, req.ownerId]
  );
  if (!owned) return res.status(403).json({ error: "Ce salon n'appartient pas à votre enseigne" });

  const sets = [];
  const params = [];
  if (req.body.name !== undefined) { sets.push('name = ?'); params.push(req.body.name); }
  if (req.body.active !== undefined) { sets.push('active = ?'); params.push(req.body.active ? 1 : 0); }
  if (!sets.length) return res.json({ ok: true });
  params.push(req.params.id);
  await pool.query(`UPDATE salons SET ${sets.join(', ')} WHERE id = ?`, params);
  if (req.body.name !== undefined) {
    logActivity(req.salon.id, 'salon_edit', 'Salon renommé "' + req.body.name + '"');
  }
  if (req.body.active !== undefined) {
    logActivity(req.salon.id, req.body.active ? 'salon_restore' : 'salon_disable', 'Salon ' + (req.body.active ? 'réactivé' : 'désactivé'));
  }
  res.json({ ok: true });
}));

// Suppression définitive d'un salon de l'enseigne. Le salon par défaut
// (secours pour les pages ouvertes sans ?salon=...) ne peut jamais être
// supprimé, sinon les bornes déjà configurées sans ce paramètre casseraient.
// Les coiffeurs/prestations/suppléments/clients de ce salon disparaissent
// avec lui (cascade en base) — irréversible.
router.delete('/salons/:id', requireAdmin, wrap(async (req, res) => {
  const [[salon]] = await pool.query(
    'SELECT id, name, is_default FROM salons WHERE id = ? AND owner_id = ?',
    [req.params.id, req.ownerId]
  );
  if (!salon) return res.status(403).json({ error: "Ce salon n'appartient pas à votre enseigne" });
  if (salon.is_default) {
    return res.status(400).json({
      error: 'Ce salon est le salon par défaut, il ne peut pas être supprimé (utilisé quand aucun ?salon= n\'est précisé dans l\'URL).'
    });
  }

  const [[{ count }]] = await pool.query(
    'SELECT COUNT(*) AS count FROM salons WHERE owner_id = ?', [req.ownerId]
  );
  if (count <= 1) {
    return res.status(400).json({ error: 'Impossible de supprimer le seul salon de votre enseigne.' });
  }

  await pool.query('DELETE FROM salons WHERE id = ?', [req.params.id]);
  logActivity(req.salon.id, 'salon_delete', 'Salon "' + salon.name + '" supprimé définitivement');
  res.json({ ok: true, deleted: true, name: salon.name });
}));

// --- Coiffeurs de toute l'enseigne, avec leur salon -----------------------
router.get('/barbers', requireAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT b.id, b.name, b.active, b.salon_id, s.name AS salon_name
     FROM barbers b JOIN salons s ON s.id = b.salon_id
     WHERE s.owner_id = ? ORDER BY s.name, b.name`,
    [req.ownerId]
  );
  res.json({ ok: true, items: rows });
}));

// Réassigne un coiffeur à un autre salon de la MÊME enseigne uniquement.
router.put('/barbers/:id/salon', requireAdmin, wrap(async (req, res) => {
  const { salon_id } = req.body;
  if (!salon_id) return res.status(400).json({ error: 'salon_id requis' });

  const [[target]] = await pool.query(
    'SELECT id FROM salons WHERE id = ? AND owner_id = ?', [salon_id, req.ownerId]
  );
  if (!target) return res.status(403).json({ error: "Ce salon n'appartient pas à votre enseigne" });

  const [[barber]] = await pool.query(
    `SELECT b.id FROM barbers b JOIN salons s ON s.id = b.salon_id
     WHERE b.id = ? AND s.owner_id = ?`,
    [req.params.id, req.ownerId]
  );
  if (!barber) return res.status(404).json({ error: 'Coiffeur introuvable' });

  await pool.query('UPDATE barbers SET salon_id = ? WHERE id = ?', [salon_id, req.params.id]);
  res.json({ ok: true });
}));

// --- Clients : tous les salons de l'enseigne, ou un seul ------------------
/**
 * Dashboard : 4 chiffres « clientèle » du salon ouvert.
 * - accounts       : comptes clients créés et confirmés (email vérifié) ;
 * - loyalty        : cartes de fidélité activées ;
 * - gifts          : cartes cadeaux en cours (ni utilisées, ni annulées) ;
 * - without_account: clients venus au salon ou ayant réservé, sans compte client (même clé client que la fidélité :
 *                    email, sinon téléphone, sinon nom ; un client dont l'email a un compte n'est pas compté).
 */
router.get('/client-stats', requireAdmin, wrap(async (req, res) => {
  const sid = req.salon.id;
  const [[acc]] = await pool.query('SELECT COUNT(*) AS n FROM clients WHERE salon_id = ? AND email_verified = 1', [sid]);
  const [[loy]] = await pool.query('SELECT COUNT(DISTINCT client_key) AS n FROM loyalty_accounts WHERE salon_id = ? AND activated_at IS NOT NULL', [sid]);
  const [[gif]] = await pool.query('SELECT COUNT(*) AS n FROM gift_cards WHERE salon_id = ? AND used_at IS NULL AND voided_at IS NULL', [sid]);
  const [accEmails] = await pool.query('SELECT LOWER(TRIM(email)) AS e FROM clients WHERE salon_id = ?', [sid]);
  const withAccount = new Set(accEmails.map((r) => r.e).filter(Boolean));
  const [people] = await pool.query(
    `SELECT client_name, email, phone FROM queue WHERE salon_id = ?
     UNION SELECT client_name, email, phone FROM appointments WHERE salon_id = ?`,
    [sid, sid]
  );
  const without = new Set();
  people.forEach((p) => {
    const email = String(p.email || '').trim().toLowerCase();
    if (email && withAccount.has(email)) return;
    const key = clientKey(p);
    if (key) without.add(key);
  });
  res.json({ ok: true, accounts: Number(acc.n), loyalty: Number(loy.n), gifts: Number(gif.n), without_account: without.size });
}));

router.get('/clients', requireAdmin, wrap(async (req, res) => {
  const salonFilter = req.query.salon; // absent ou 'all' => tous les salons

  let salonIds;
  if (!salonFilter || salonFilter === 'all') {
    const [rows] = await pool.query('SELECT id FROM salons WHERE owner_id = ?', [req.ownerId]);
    salonIds = rows.map((r) => r.id);
  } else {
    const [[owned]] = await pool.query(
      'SELECT id FROM salons WHERE id = ? AND owner_id = ?', [salonFilter, req.ownerId]
    );
    if (!owned) return res.status(403).json({ error: "Ce salon n'appartient pas à votre enseigne" });
    salonIds = [salonFilter];
  }

  if (salonIds.length === 0) return res.json({ ok: true, items: [] });

  const [rows] = await pool.query(
    `SELECT q.*, s.name AS service_name, sal.name AS salon_name
     FROM queue q
     LEFT JOIN services s ON s.id = q.service_id
     JOIN salons sal ON sal.id = q.salon_id
     WHERE q.salon_id IN (?)
     ORDER BY q.checkin_at DESC LIMIT 300`,
    [salonIds]
  );

  const items = rows.map((r) => Object.assign({}, r, {
    position: r.queue_position,
    checkin_at: utcIso(r.checkin_at),
    start_at: utcIso(r.start_at),
    end_at: utcIso(r.end_at)
  }));

  res.json({ ok: true, items });
}));

/**
 * Journal d'activité (Paramètres > Journal d'activité) : même logique de
 * filtre par salon que /clients ci-dessus, paginé (le journal peut vite
 * devenir long sur une enseigne active).
 */
router.get('/activity-log', requireAdmin, wrap(async (req, res) => {
  // Journal ISOLÉ par salon : par défaut, uniquement le salon actuellement ouvert dans le dashboard
  // (avant, tous les salons de l'enseigne se mélangeaient). 'all' reste possible si demandé explicitement.
  const salonFilter = req.query.salon || req.salon.id;

  let salonIds;
  if (salonFilter === 'all') {
    const [rows] = await pool.query('SELECT id FROM salons WHERE owner_id = ?', [req.ownerId]);
    salonIds = rows.map((r) => r.id);
  } else {
    const [[owned]] = await pool.query(
      'SELECT id FROM salons WHERE id = ? AND owner_id = ?', [salonFilter, req.ownerId]
    );
    if (!owned) return res.status(403).json({ error: "Ce salon n'appartient pas à votre enseigne" });
    salonIds = [salonFilter];
  }

  if (salonIds.length === 0) return res.json({ ok: true, items: [], total: 0, page: 1, per_page: 25, total_pages: 1 });

  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = Math.min(100, Math.max(1, Number(req.query.per_page) || 25));

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM activity_log WHERE salon_id IN (?)`, [salonIds]
  );
  const [rows] = await pool.query(
    `SELECT a.*, s.name AS salon_name
     FROM activity_log a
     JOIN salons s ON s.id = a.salon_id
     WHERE a.salon_id IN (?)
     ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
    [salonIds, perPage, (page - 1) * perPage]
  );

  const items = rows.map((r) => Object.assign({}, r, { created_at: utcIso(r.created_at) }));
  res.json({ ok: true, items, total, page, per_page: perPage, total_pages: Math.max(1, Math.ceil(total / perPage)) });
}));
// en clair) d'ajouter un email de récupération, pour pouvoir ensuite
// utiliser "mot de passe oublié". Ne change pas le mot de passe lui-même.
/**
 * Profil de l'owner connecté (nom + email) - pour préremplir le
 * formulaire Compte côté dashboard. Le nom sert notamment à ce que
 * l'assistant IA puisse s'adresser à l'admin par son prénom dès le
 * premier échange, plutôt que de rester anonyme.
 */
router.get('/profile', requireAdmin, wrap(async (req, res) => {
  const [[owner]] = await pool.query('SELECT name, email FROM owners WHERE id = ?', [req.ownerId]);
  res.json({ ok: true, name: owner ? owner.name : null, email: owner ? owner.email : null });
}));

router.put('/name', requireAdmin, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Le nom est requis' });
  if (name.length > 255) return res.status(400).json({ error: 'Nom trop long' });

  await pool.query('UPDATE owners SET name = ? WHERE id = ?', [name, req.ownerId]);
  logActivity(req.salon.id, 'account_edit', 'Nom du compte modifié en "' + name + '"');
  res.json({ ok: true });
}));

// Validation obligatoire de la nouvelle adresse admin : ancienne adresse conservée.
router.put('/email', requireAdmin, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) return res.status(400).json({ error: 'Adresse email invalide' });
  const [[owner]] = await pool.query('SELECT email FROM owners WHERE id = ?', [req.ownerId]);
  if (!owner) return res.status(404).json({ error: 'Compte introuvable' });
  if (String(owner.email || '').toLowerCase() === email) return res.json({ ok: true, unchanged: true });
  const [[existing]] = await pool.query('SELECT id FROM owners WHERE (email = ? OR pending_email = ?) AND id != ?', [email, email, req.ownerId]);
  if (existing) return res.status(409).json({ error: 'Un autre compte utilise déjà cet email' });
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 15 * 60 * 1000);
  const base = require('../lib/safeUrl').safeBaseUrl(req, req.body.base_url);
  const url = new URL('/dashboard.html', base);
  url.searchParams.set('admin_email_verify', token);
  try { await sendAdminEmailVerification(req.salon.id, email, url.toString()); }
  catch (err) { console.error('[admin email] SMTP:', err.message); return res.status(503).json({ error: 'Impossible d’envoyer le lien de validation' }); }
  await pool.query('UPDATE owners SET pending_email = ?, email_change_token = ?, email_change_expires = ? WHERE id = ?', [email, token, expires, req.ownerId]);
  if (owner.email) {
    try { await sendClientSecurityNotice(req.salon.id, owner.email, 'Demande de modification de votre email', 'Une demande de changement de votre adresse email administrateur a été effectuée. Si ce n’était pas vous, contactez le support.'); }
    catch (err) { console.error('[admin email] notification:', err.message); }
  }
  res.json({ ok: true, email_verification_pending: true });
}));

// Le jeton ne vaut que pour l'enseigne authentifiée ; usage unique.
router.post('/email/verify', requireAdmin, wrap(async (req, res) => {
  const token = String(req.body.token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: 'Lien invalide' });
  const [[pending]] = await pool.query('SELECT pending_email FROM owners WHERE id = ? AND email_change_token = ? AND email_change_expires > NOW()', [req.ownerId, token]);
  if (!pending || !pending.pending_email) return res.status(400).json({ error: 'Lien invalide ou expiré' });
  const [[existing]] = await pool.query('SELECT id FROM owners WHERE email = ? AND id != ?', [pending.pending_email, req.ownerId]);
  if (existing) return res.status(409).json({ error: 'Cette adresse est déjà utilisée' });
  await pool.query('UPDATE owners SET email = pending_email, pending_email = NULL, email_change_token = NULL, email_change_expires = NULL WHERE id = ? AND email_change_token = ? AND email_change_expires > NOW()', [req.ownerId, token]);
  logActivity(req.salon.id, 'account_edit', 'Adresse email administrateur vérifiée et modifiée');
  res.json({ ok: true });
}));

router.put('/password', requireAdmin, wrap(async (req, res) => {
  const { current_password, new_password } = req.body;
  const passwordAttemptKeys = await guardPasswordAttempt(req, res, 'owner-password-change', req.ownerId);
  if (!passwordAttemptKeys) return;
  if (!current_password) return res.status(400).json({ error: 'Mot de passe actuel obligatoire' });
  if (typeof new_password !== 'string' || new_password.length < 8) return res.status(400).json({ error: 'Le nouveau mot de passe doit contenir au moins 8 caractères' });
  const [[owner]] = await pool.query('SELECT email, password_hash, admin_password FROM owners WHERE id = ?', [req.ownerId]);
  if (!owner) return res.status(404).json({ error: 'Compte introuvable' });
  const valid = owner.password_hash ? await verifyPassword(current_password, owner.password_hash) :
    (owner.admin_password ? require('../lib/password').timingSafeStringEqual(current_password, owner.admin_password.trim()) : false);
  if (!valid) { await failPasswordAttempt(passwordAttemptKeys); return res.status(403).json({ error: 'Mot de passe actuel incorrect' }); }
  await clearPasswordAttempt(passwordAttemptKeys);
  const hash = await hashPassword(new_password);
  await pool.query('UPDATE owners SET password_hash = ?, admin_password = NULL WHERE id = ?', [hash, req.ownerId]);
  logActivity(req.salon.id, 'account_edit', 'Mot de passe administrateur modifié');
  if (owner.email) {
    try { await sendClientSecurityNotice(req.salon.id, owner.email, 'Mot de passe administrateur modifié', 'Votre mot de passe administrateur vient d’être modifié. Si ce n’était pas vous, contactez immédiatement le support.'); }
    catch (err) { console.error('[admin password] notification:', err.message); }
  }
  res.json({ ok: true });
}));

const DEFAULT_MARKETING_SETTINGS = {
  loyalty_threshold: 10,
  loyalty_service_threshold: 10,
  loyalty_product_threshold: 10,
  loyalty_service_discount_pct: 50,
  loyalty_product_discount_pct: 20
};

/**
 * Réglages marketing (fidélité) — au niveau de l'ENSEIGNE, pas du
 * salon, cohérent avec le cumul des points partagé entre tous les
 * salons du même propriétaire.
 */
router.get('/marketing-settings', requireAdminOrBarber, wrap(async (req, res) => {
  const raw = await getOwnerSettings(req.ownerId);
  const out = {};
  Object.keys(DEFAULT_MARKETING_SETTINGS).forEach((k) => {
    out[k] = raw[k] !== undefined ? Number(raw[k]) : DEFAULT_MARKETING_SETTINGS[k];
  });
  // Paliers jamais réglés : ils reprennent l'ancien palier unique (aucun changement pour le salon).
  const t = thresholdsFrom(raw);
  out.loyalty_service_threshold = t.service;
  out.loyalty_product_threshold = t.product;
  res.json({ ok: true, settings: out });
}));

router.put('/marketing-settings', requireAdmin, wrap(async (req, res) => {
  const updates = {};
  Object.keys(DEFAULT_MARKETING_SETTINGS).forEach((k) => {
    if (req.body[k] !== undefined) updates[k] = Number(req.body[k]);
  });

  if (Object.values(updates).some((n) => !Number.isFinite(n))) {
    return res.status(400).json({ error: 'Valeur invalide' });
  }
  for (const k of ['loyalty_threshold', 'loyalty_service_threshold', 'loyalty_product_threshold']) {
    if (updates[k] !== undefined && (updates[k] < 1 || !Number.isInteger(updates[k]))) {
      return res.status(400).json({ error: 'Le nombre de points doit être un entier d\'au moins 1' });
    }
  }
  // L'ancien palier unique suit le palier prestation (email d'activation, anciens écrans).
  if (updates.loyalty_service_threshold !== undefined) updates.loyalty_threshold = updates.loyalty_service_threshold;
  for (const k of ['loyalty_service_discount_pct', 'loyalty_product_discount_pct']) {
    if (updates[k] !== undefined && (updates[k] < 0 || updates[k] > 100)) {
      return res.status(400).json({ error: 'Le pourcentage doit être entre 0 et 100' });
    }
  }

  await setOwnerSettings(req.ownerId, updates);
  logActivity(req.salon.id, 'settings_edit', 'Réglages de fidélité modifiés');
  res.json({ ok: true });
}));

/**
 * Historique des cadeaux vendus dans CE salon (achat, utilisation,
 * bénéficiaire, contenu) — vue admin uniquement.
 */
router.get('/gift-cards', requireAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT g.*, b.name AS barber_name
     FROM gift_cards g
     LEFT JOIN sales s ON s.id = g.sale_id
     LEFT JOIN barbers b ON b.id = s.barber_id
     WHERE g.salon_id = ? AND g.merged_into IS NULL ORDER BY g.created_at DESC LIMIT 300`,
    [req.salon.id]
  );
  const bal = await GC.balances(pool, rows.map((g) => g.id)), moves = await GC.history(pool, rows.map((g) => g.id));
  // Argent déjà encaissé dont la prestation reste à faire (cartes bloquées exclues), sur TOUTES les cartes du salon.
  const [[due]] = await pool.query('SELECT COALESCE(SUM(m.amount_cents), 0) AS n FROM gift_card_moves m JOIN gift_cards g ON g.id = m.gift_card_id WHERE g.salon_id = ? AND g.voided_at IS NULL', [req.salon.id]);
  res.json({
    ok: true,
    outstanding_cents: Number(due.n),
    items: rows.map((g) => {
      let items = [];
      try { items = JSON.parse(g.items_json || '[]'); } catch (e) { items = []; }
      return {
        id: g.id,
        recipient_name: g.recipient_name,
        recipient_email: g.recipient_email,
        recipient_phone: g.recipient_phone,
        amount_cents: (moves[g.id] || []).reduce((a, m) => a + (m.kind === 'load' ? m.amount_cents : 0), 0) || g.amount_cents,   // tout ce qui a été acheté dessus
        balance_cents: bal[g.id].balance, held_cents: bal[g.id].held,
        moves: moves[g.id] || [],
        items,
        code: g.code,
        barber_name: g.barber_name || null,
        used_at: g.used_at ? utcIso(g.used_at) : null,
        voided_at: g.voided_at ? utcIso(g.voided_at) : null,
        created_at: utcIso(g.created_at)
      };
    })
  });
}));

/**
 * Désactive/réactive un bon cadeau (bascule) : le rend inutilisable
 * sans le supprimer, pour garder une trace (ex. cadeau annulé après
 * remboursement) - distinct d'un bon déjà remis au client (used_at).
 * Impossible sur un bon déjà utilisé (n'aurait pas de sens).
 */
router.post('/gift-cards/:id/void', requireAdmin, wrap(async (req, res) => {
  const [[gift]] = await pool.query('SELECT * FROM gift_cards WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!gift) return res.status(404).json({ error: 'Cadeau introuvable' });
  if (gift.used_at) return res.status(409).json({ error: 'Ce cadeau a déjà été utilisé, impossible de le désactiver' });

  const nowVoided = !gift.voided_at;
  await pool.query('UPDATE gift_cards SET voided_at = ? WHERE id = ?', [nowVoided ? new Date() : null, gift.id]);
  logActivity(req.salon.id, nowVoided ? 'gift_card_void' : 'gift_card_restore',
    'Bon cadeau ' + (gift.amount_cents / 100).toFixed(2) + ' € pour ' + gift.recipient_name + ' ' + (nowVoided ? 'désactivé' : 'réactivé'));
  res.json({ ok: true, voided: nowVoided });
}));

/** Regroupe sur cette carte toutes les autres cartes actives du même email : un seul solde, tous les codes restent bons. */
router.post('/gift-cards/:id/merge', requireAdmin, wrap(async (req, res) => {
  let card, n, left;
  try {
    await withCashLock(req.salon.id, async (db) => {
      card = await GC.lockCard(db, req.salon.id, { id: req.params.id });
      if (!card) throw new HttpError(404, 'Carte cadeau introuvable');
      if (card.voided_at) throw new HttpError(409, 'Cette carte est bloquée.');
      n = await GC.mergeInto(db, req.salon.id, card, "l'admin");
      if (!n) throw new HttpError(409, 'Aucune autre carte active avec cet email.');
    });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  left = (await GC.balanceOf(pool, card.id)).balance;
  logActivity(req.salon.id, 'gift_card_merge', (n + 1) + ' cartes cadeaux de ' + card.recipient_name + ' regroupées, reste ' + GC.euros(left));
  res.json({ ok: true, balance_cents: left });
}));

/** Suppression définitive d'un bon cadeau (perd son historique). */
router.delete('/gift-cards/:id', requireAdmin, (req, res) => {
  // De l'argent a été encaissé : une carte et son historique ne s'effacent plus, on la bloque.
  res.status(409).json({ error: 'Une carte cadeau ne se supprime pas (son historique doit rester). Vous pouvez la bloquer.' });
});

/**
 * Correction du solde par l'admin (+ ou -) : mot de passe redemandé, motif obligatoire (visible du client), nouvelle ligne dans
 * l'historique. Jamais en dessous de 0 € ni au-dessus du plafond d'une carte. Le bénéficiaire reçoit son nouveau solde.
 */
router.post('/gift-cards/:id/adjust', requireAdmin, wrap(async (req, res) => {
  const cents = Number(req.body.amount_cents), reason = String(req.body.reason || '').trim().slice(0, 120);
  if (!Number.isInteger(cents) || cents === 0 || Math.abs(cents) > GC.MAX_CARD_CENTS) return res.status(400).json({ error: 'Montant invalide' });
  if (reason.length < 3) return res.status(400).json({ error: 'Indiquez le motif de la correction.' });
  const rlKey = 'gift-adjust:' + req.salon.owner_id + ':' + (req.ip || 'unknown'), blockedFor = isBlocked(rlKey);
  if (blockedFor) { res.set('Retry-After', String(blockedFor)); return res.status(429).json({ error: 'Trop de tentatives, réessayez plus tard.' }); }
  const pw = typeof req.body.password === 'string' ? req.body.password : '';
  if (!pw || !(await verifyOwnerPassword(req.salon, pw))) { recordFailure(rlKey); return res.status(403).json({ error: 'Mot de passe admin incorrect.' }); }
  recordSuccess(rlKey);
  let card, left;
  try {
    left = await withCashLock(req.salon.id, async (db) => {
      card = await GC.lockCard(db, req.salon.id, { id: req.params.id });
      if (!card) throw new HttpError(404, 'Carte cadeau introuvable');
      const b = await GC.balanceOf(pool, card.id);
      if (b.balance + cents < 0) throw new HttpError(409, 'Il ne reste que ' + GC.euros(b.balance) + ' sur cette carte.');
      if (b.balance + cents > GC.MAX_CARD_CENTS) throw new HttpError(409, 'Une carte ne peut pas dépasser ' + GC.euros(GC.MAX_CARD_CENTS) + '.');
      return GC.addMove(db, { salonId: req.salon.id, cardId: card.id, kind: 'adjust', cents, label: reason, by: "l'admin" });
    });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  const signed = (cents < 0 ? '-' : '+') + GC.euros(Math.abs(cents));
  logActivity(req.salon.id, 'gift_card_adjust', 'Carte cadeau de ' + card.recipient_name + ' corrigée de ' + signed + ' (' + reason + '), reste ' + GC.euros(left));
  let emailSent = true;
  try {
    await sendGiftUsed(req.salon.id, card.recipient_email, { recipientName: card.recipient_name, adjusted: signed + ' (' + reason + ')', left: GC.euros(left), accountUrl: compteLink(req, { email: card.recipient_email }) });
  } catch (e) { emailSent = false; console.error('[gift] email de correction non envoyé :', e.message); }
  res.json({ ok: true, balance_cents: left, email_sent: emailSent });
}));

/**
 * Renvoie l'email de confirmation d'un cadeau (avec son code) — filet
 * de sécurité en cas de souci d'envoi (spam, mauvaise adresse
 * corrigée depuis, etc.). Inutile pour un cadeau déjà utilisé.
 */
router.post('/gift-cards/:id/resend', requireAdmin, wrap(async (req, res) => {
  const [[gift]] = await pool.query(
    'SELECT * FROM gift_cards WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!gift) return res.status(404).json({ error: 'Cadeau introuvable' });
  if (gift.used_at) return res.status(409).json({ error: 'Ce cadeau a déjà été utilisé' });

  let giftItems = [];
  try { giftItems = JSON.parse(gift.items_json || '[]'); } catch (e) { giftItems = []; }

  try {
    await sendGiftConfirmation(req.salon.id, gift.recipient_email, {
      recipientName: gift.recipient_name,
      amountEur: GC.euros(gift.amount_cents), leftEur: GC.euros((await GC.balanceOf(pool, gift.id)).balance),
      items: giftItems,
      code: gift.code,
      accountUrl: compteLink(req, { email: gift.recipient_email })
    });
  } catch (err) {
    return res.status(502).json({ error: "Échec de l'envoi — vérifiez la configuration SMTP du salon (Réglages)." });
  }

  res.json({ ok: true });
}));

/**
 * Comptes fidélité de cette ENSEIGNE (tous salons confondus) — vue
 * admin, pour voir qui a combien de points/récompenses en attente.
 */
router.get('/loyalty-accounts', requireAdmin, wrap(async (req, res) => {
  const LC = require('../lib/loyaltyCards');
  const [rows] = await pool.query(
    'SELECT id, card_id, client_name, client_key, recipient_email, points, rewards_available, activated_at, updated_at FROM loyalty_accounts ' +
    'WHERE salon_id = ? AND activated_at IS NOT NULL ORDER BY updated_at DESC LIMIT 1000',
    [req.salon.id]
  );
  const cards = await LC.cardsForOwner(req.ownerId);
  const loyaltyT = await thresholdsForOwner(req.ownerId);
  res.json({
    ok: true,
    thresholds: loyaltyT,
    cards: cards.map((c) => ({ id: c.id, name: c.name, published: c.published })),
    // Une seule carte : les comptes d'une ancienne carte d'essai (supprimée de l'affichage) ne sont pas listés.
    items: rows.filter((r) => !r.card_id || cards.some((c) => c.id === r.card_id)).map((r) => {
      const card = cards.find((c) => c.id === r.card_id);
      return Object.assign({}, r, {
        card_name: '',
        available: card ? LC.availableTiers(card, r.points).map((t) => t.label) : [],
        rewards: rewardsFor(r.points, loyaltyT),
        activated_at: utcIso(r.activated_at),
        updated_at: utcIso(r.updated_at)
      });
    })
  });
}));

/* ---------- Cartes de fidélité (Marketing) : plusieurs cartes, publiées ou non ---------- */
router.get('/loyalty-cards', requireAdminOrBarber, wrap(async (req, res) => {
  const LC = require('../lib/loyaltyCards');
  const cards = await LC.cardsForOwner(req.ownerId, { withImage: req.query.images === '1' });
  const [counts] = await pool.query(
    'SELECT card_id, COUNT(*) AS n FROM loyalty_accounts WHERE owner_id = ? AND activated_at IS NOT NULL GROUP BY card_id', [req.ownerId]);
  cards.forEach((c) => { const r = counts.find((x) => x.card_id === c.id); c.members = r ? Number(r.n) : 0; });
  res.json({ ok: true, items: cards });
}));

router.post('/loyalty-cards', requireAdmin, wrap(async (req, res) => {
  // Une seule carte de fidélité : on modifie la carte existante, on n'en crée pas d'autre.
  const [[exists]] = await pool.query('SELECT id FROM loyalty_cards WHERE owner_id = ? LIMIT 1', [req.ownerId]);
  if (exists) return res.status(409).json({ error: 'Il y a une seule carte de fidélité : modifiez-la.' });
  try {
    const id = await require('../lib/loyaltyCards').saveCard(req.ownerId, req.body || {}, null);
    logActivity(req.salon.id, 'loyalty_card', 'Carte de fidélité créée : ' + String(req.body.name || '').slice(0, 120));
    res.json({ ok: true, id });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}));

router.put('/loyalty-cards/:id', requireAdmin, wrap(async (req, res) => {
  try {
    await require('../lib/loyaltyCards').saveCard(req.ownerId, req.body || {}, req.params.id);
    require('../lib/wallet').touchOwner(req.ownerId).catch((e) => console.error('[wallet] ' + e.message));
    logActivity(req.salon.id, 'loyalty_card', 'Carte de fidélité modifiée : ' + String(req.body.name || '').slice(0, 120));
    res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}));

// Publier / dépublier sans tout renvoyer (liste de Marketing).
router.post('/loyalty-cards/:id/publish', requireAdmin, wrap(async (req, res) => {
  return res.status(400).json({ error: 'La carte de fidélité est toujours active.' });
  const [r] = await pool.query('UPDATE loyalty_cards SET published = ? WHERE id = ? AND owner_id = ?', [req.body.published ? 1 : 0, req.params.id, req.ownerId]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Carte introuvable' });
  res.json({ ok: true });
}));

// Supprimer une carte : seulement si aucun client n'a de points dessus (sinon : la dépublier).
router.delete('/loyalty-cards/:id', requireAdmin, wrap(async (req, res) => {
  return res.status(400).json({ error: 'La carte de fidélité ne peut pas être supprimée.' });
  const [[c]] = await pool.query('SELECT id, name FROM loyalty_cards WHERE id = ? AND owner_id = ?', [req.params.id, req.ownerId]);
  if (!c) return res.status(404).json({ error: 'Carte introuvable' });
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM loyalty_accounts WHERE card_id = ?', [c.id]);
  if (Number(n.n)) return res.status(409).json({ error: Number(n.n) + ' client(s) ont cette carte : dépubliez-la plutôt (leurs points sont conservés).' });
  await pool.query('DELETE FROM loyalty_cards WHERE id = ?', [c.id]);
  logActivity(req.salon.id, 'loyalty_card', 'Carte de fidélité supprimée : ' + c.name);
  res.json({ ok: true });
}));

/* ---------- Carte de fidélité dans le téléphone (Google Wallet, Apple Wallet) : design propre à CE salon ---------- */
router.get('/wallet-design', requireAdmin, wrap(async (req, res) => {
  const wallet = require('../lib/wallet');
  const apple = require('../lib/appleWallet');
  const [[d]] = await pool.query('SELECT enabled, apple_strip IS NOT NULL AS iphone, title, color, band, hero_img, version, google_version, google_error, published_at FROM wallet_designs WHERE salon_id = ?', [req.salon.id]);
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM wallet_passes WHERE salon_id = ? AND google_created = 1', [req.salon.id]);
  const [[i]] = await pool.query('SELECT COUNT(DISTINCT w.account_id) AS n FROM wallet_apple_devices w JOIN wallet_passes p ON p.account_id = w.account_id WHERE p.salon_id = ?', [req.salon.id]);
  const end = apple.certificateEnd();
  res.json({ ok: true, google: Boolean(wallet.googleConfig()), cards: Number(n.n), apple: Boolean(apple.appleConfig()), apple_cards: Number(i.n), apple_end: end ? end.toISOString() : null, design: d ? {
    iphone: Boolean(d.iphone),
    enabled: Boolean(d.enabled), title: d.title, color: d.color, band: d.band, hero: d.band === 'image' ? d.hero_img : null,
    published_at: utcIso(d.published_at), sent: d.google_version === d.version, error: d.google_error || null } : null });
}));
router.put('/wallet-design', requireAdmin, wrap(async (req, res) => {
  const wallet = require('../lib/wallet');
  try { await wallet.saveDesign(req.salon.id, req.body || {}, fallbackOrigin(req)); }
  catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); throw err; }
  logActivity(req.salon.id, 'loyalty_card', 'Carte de fidélité sur téléphone : design publié');
  res.json({ ok: true });
}));
// Ne plus la proposer : les cartes déjà ajoutées restent dans les téléphones et continuent de se mettre à jour.
router.post('/wallet-design/disable', requireAdmin, wrap(async (req, res) => {
  await pool.query('UPDATE wallet_designs SET enabled = 0 WHERE salon_id = ?', [req.salon.id]);
  logActivity(req.salon.id, 'loyalty_card', 'Carte de fidélité sur téléphone : plus proposée aux clients');
  res.json({ ok: true });
}));
/** La caisse montre « Scanner une carte » seulement si ce salon a des cartes dans des téléphones ou les propose. */
router.get('/wallet-scan', requireAdminOrBarber, wrap(async (req, res) => {
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM wallet_passes WHERE salon_id = ? AND (google_created = 1 OR apple_state IS NOT NULL)', [req.salon.id]);
  res.json({ ok: true, enabled: Number(n.n) > 0 || await require('../lib/wallet').googleAvailable(req.salon.id) || await require('../lib/appleWallet').appleAvailable(req.salon.id) });
}));
/** QR de la carte scanné en caisse : à qui est-elle ? (lecture seule, salon de la caisse uniquement) */
router.get('/wallet-scan/:code', requireAdminOrBarber, wrap(async (req, res) => {
  const [[a]] = await pool.query(
    `SELECT la.id, la.card_id, la.client_key, la.client_name, la.points, la.activated_at, p.salon_id
     FROM wallet_passes p JOIN loyalty_accounts la ON la.id = p.account_id WHERE p.scan_code = ?`, [String(req.params.code)]);
  if (!a) return res.status(404).json({ error: 'Carte de fidélité inconnue.' });
  if (a.salon_id !== req.salon.id) return res.status(409).json({ error: 'Cette carte est celle d\'un autre salon.' });
  if (!a.activated_at) return res.status(409).json({ error: 'La carte de fidélité de ' + a.client_name + ' est désactivée.' });
  const LC = require('../lib/loyaltyCards');
  const card = (await LC.cardsForSalon(req.salon.id)).find((c) => c.id === a.card_id);
  const [rows] = await pool.query(
    "SELECT id, client_name, email, phone, status, paid_at FROM queue WHERE salon_id = ? AND status <> 'cancelled' AND checkin_at > UTC_TIMESTAMP() - INTERVAL 3 DAY", [req.salon.id]);
  res.json({ ok: true, client_name: a.client_name, points: a.points,
    tiers: card ? card.tiers.map((t) => ({ points: t.points, label: t.label, ready: a.points >= t.points })) : [],
    queue_ids: rows.filter((r) => clientKey(r) === a.client_key).map((r) => r.id) });
}));

/**
 * Désactive une carte de fidélité (activated_at repassé à NULL) : le
 * client n'accumule plus de points et la carte disparaît de cette
 * liste, MAIS les points déjà cumulés restent en base - une future
 * réactivation (bouton "Activer carte de fidélité" à la caisse)
 * reprendra l'historique existant plutôt que de repartir de zéro.
 * Différent d'une suppression définitive (route DELETE ci-dessous).
 */
router.post('/loyalty-accounts/:id/deactivate', requireAdmin, wrap(async (req, res) => {
  const [[account]] = await pool.query('SELECT * FROM loyalty_accounts WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!account) return res.status(404).json({ error: 'Compte fidélité introuvable' });
  await pool.query("UPDATE loyalty_accounts SET activated_at = NULL, disabled_by = 'admin' WHERE id = ?", [account.id]);
  logActivity(req.salon.id, 'loyalty_deactivate', 'Carte de fidélité désactivée pour ' + account.client_name + ' (points conservés)');
  res.json({ ok: true });
}));

/** Suppression définitive d'un compte fidélité (perd points et historique). */
router.delete('/loyalty-accounts/:id', requireAdmin, wrap(async (req, res) => {
  const [[account]] = await pool.query('SELECT * FROM loyalty_accounts WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!account) return res.status(404).json({ error: 'Compte fidélité introuvable' });
  await pool.query('DELETE FROM loyalty_accounts WHERE id = ?', [account.id]);
  logActivity(req.salon.id, 'loyalty_delete', 'Carte de fidélité supprimée pour ' + account.client_name + ' (' + account.points + ' points perdus)');
  res.json({ ok: true });
}));

/**
 * Active la carte de fidélité d'un client — SEULEMENT sur demande
 * explicite du coiffeur (qui a demandé l'accord du client). Tant que
 * ce n'est pas fait, ce client n'accumule jamais le moindre point,
 * même s'il revient plusieurs fois. Email obligatoire pour envoyer la
 * confirmation. Accessible aux coiffeurs par PIN (activation depuis la
 * caisse), pas seulement l'admin.
 */
router.post('/loyalty-accounts/activate', requireAdminOrBarber, wrap(async (req, res) => {
  const clientName = String(req.body.client_name || '').trim();
  const email = String(req.body.client_email || '').trim();
  const phone = String(req.body.client_phone || '').trim();
  if (!clientName) return res.status(400).json({ error: 'Le nom du client est requis' });
  if (!email) return res.status(400).json({ error: "L'email du client est requis pour activer sa carte" });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Adresse email invalide (exemple : prenom@gmail.com).' });
  if (phone && !isValidPhone(phone)) return res.status(400).json({ error: 'Numéro de téléphone invalide (exemple : 06 12 34 56 78).' });

  const key = clientKey({ email, phone, client_name: clientName });
  if (!key) return res.status(400).json({ error: 'Impossible d\'identifier ce client' });

  // Cartes à activer : celles cochées en caisse (card_ids) ; sans précision (ancienne caisse) : la 1re carte publiée.
  const LC = require('../lib/loyaltyCards');
  const published = await LC.cardsForOwner(req.ownerId, { publishedOnly: true });
  if (!published.length) return res.status(400).json({ error: 'Aucune carte de fidélité publiée (Marketing > Cartes de fidélité)' });
  const wanted = Array.isArray(req.body.card_ids) && req.body.card_ids.length
    ? published.filter((c) => req.body.card_ids.indexOf(c.id) !== -1) : published.slice(0, 1);
  if (!wanted.length) return res.status(400).json({ error: 'Carte de fidélité introuvable' });

  const activated = [];
  for (const card of wanted) {
    const [[existing]] = await pool.query(
      'SELECT id, activated_at FROM loyalty_accounts WHERE salon_id = ? AND client_key = ? AND card_id = ?',
      [req.salon.id, key, card.id]
    );
    if (existing && existing.activated_at) continue;
    if (existing) {
      await pool.query('UPDATE loyalty_accounts SET activated_at = NOW(), disabled_by = NULL, recipient_email = ?, client_name = ? WHERE id = ?', [email, clientName, existing.id]);
    } else {
      try {
        await pool.query(
          `INSERT INTO loyalty_accounts (id, owner_id, salon_id, card_id, client_key, client_name, recipient_email, activated_at)
           VALUES (UUID(), ?, ?, ?, ?, ?, ?, NOW())`,
          [req.ownerId, req.salon.id, card.id, key, clientName, email]
        );
      } catch (err) {
        // Double clic : la seconde activation de la même carte trouve la première déjà enregistrée.
        if (err && err.code === 'ER_DUP_ENTRY') continue;
        throw err;
      }
    }
    activated.push(card);
  }
  if (!activated.length) {
    return res.status(409).json({ error: wanted.length > 1 ? 'Ce client a déjà ces cartes de fidélité' : 'Ce client a déjà cette carte de fidélité' });
  }
  logActivity(req.salon.id, 'loyalty_activate', 'Carte(s) de fidélité activée(s) pour ' + clientName + ' : ' + activated.map((c) => c.name).join(', '));

  try {
    // Le client a-t-il déjà un compte client avec cet email ? -> « Voir ma carte » ; sinon « Créer mon compte ».
    const [[acct]] = await pool.query('SELECT id FROM clients WHERE salon_id = ? AND LOWER(TRIM(email)) = ? LIMIT 1', [req.salon.id, email.toLowerCase()]);
    await sendLoyaltyActivation(req.salon.id, email, {
      clientName, cards: activated.map((c) => ({ name: c.name, rule: LC.ruleText(c) })),
      hasAccount: Boolean(acct), accountUrl: compteLink(req, { signup: !acct, email }),
      ...(await require('../lib/wallet').emailLinks(req.salon.id, key).catch(() => ({})))
    });
  } catch (err) {
    console.error('[fidélité] envoi email d\'activation échoué:', err.message);
  }

  res.json({ ok: true, activated: activated.map((c) => c.id) });
}));

/**
 * Statut marketing (fidélité + cadeaux non utilisés) d'un client
 * précis, identifié par ses coordonnées — pour le tiroir "fiche
 * client" du dashboard admin.
 */
router.get('/client-marketing', requireAdminOrBarber, wrap(async (req, res) => {
  const email = String(req.query.email || '').trim();
  const phone = String(req.query.phone || '').trim();
  const name = String(req.query.name || '').trim();
  const key = clientKey({ email, phone, client_name: name });
  if (!key) return res.json({ ok: true, loyalty: null, gifts: [] });

  const LC = require('../lib/loyaltyCards');
  const cards = await LC.clientCards(req.salon.id, key, { includeInactive: true });
  // Ancien format : la 1re carte (tiroir client tant que la page n'est pas rechargée).
  const [[loyalty]] = await pool.query(
    'SELECT points, rewards_available, activated_at FROM loyalty_accounts WHERE salon_id = ? AND client_key = ? ORDER BY activated_at IS NULL, updated_at DESC LIMIT 1',
    [req.salon.id, key]
  );
  const publishedCards = await LC.cardsForOwner(req.ownerId, { publishedOnly: true });

  const [allGifts] = await pool.query(
    'SELECT id, recipient_name, recipient_phone, recipient_email, amount_cents, items_json, used_at, voided_at, created_at ' +
    'FROM gift_cards WHERE salon_id = ? AND merged_into IS NULL ORDER BY created_at DESC',
    [req.salon.id]
  );
  const relevantGifts = allGifts.filter((g) => {
    const gKey = clientKey({ email: g.recipient_email, phone: g.recipient_phone, client_name: g.recipient_name });
    return gKey === key;
  }).map((g) => {
    let items = [];
    try { items = JSON.parse(g.items_json || '[]'); } catch (e) { items = []; }
    return {
      id: g.id,
      amount_cents: g.amount_cents,
      items,
      blocked: Boolean(g.voided_at),
      used_at: g.used_at ? utcIso(g.used_at) : null,
      created_at: utcIso(g.created_at)
    };
  });

  const giftBal = await GC.balances(pool, relevantGifts.map((g) => g.id));
  relevantGifts.forEach((g) => { g.balance_cents = giftBal[g.id].balance; });
  const loyaltyT = await thresholdsForOwner(req.ownerId);
  res.json({
    ok: true,
    loyalty: loyalty ? {
      points: loyalty.points,
      rewards_available: loyalty.rewards_available,
      rewards: rewardsFor(loyalty.points, loyaltyT),
      thresholds: loyaltyT,
      activated: Boolean(loyalty.activated_at)
    } : null,
    loyalty_cards: cards,
    loyalty_missing: publishedCards.filter((c) => !cards.some((x) => x.card_id === c.id && x.activated)).map((c) => ({ card_id: c.id, name: c.name })),
    gifts: relevantGifts
  });
}));

/**
 * Periode de caisse actuellement OUVERTE (depuis la derniere cloture,
 * ou depuis le debut si jamais cloture) - total, nombre de ventes,
 * detail par mode de paiement, detail par coiffeur.
 */
/**
 * Ventilation par moyen de paiement. Une vente "partage" (une part en
 * espèces, le reste par carte) est coupée en deux : la part espèces va dans
 * "especes" (donc dans les espèces attendues dans le tiroir) et le reste dans
 * "cb" - sinon le comptage du tiroir à la clôture serait faux.
 */
function addSaleToMethods(byMethod, s) {
  if (s.payment_method === 'cadeau') return;   // tout payé par carte cadeau : rien d'encaissé (voir giftSummary)
  if (s.payment_method === 'partage' && s.cash_cents != null) {
    const cash = Number(s.cash_cents);
    byMethod.especes = (byMethod.especes || 0) + cash;
    byMethod.cb = (byMethod.cb || 0) + (s.total_price_cents - cash);
    return;
  }
  byMethod[s.payment_method] = (byMethod[s.payment_method] || 0) + s.total_price_cents;
}

/** Remises de la période (Z) : nombre, total remisé, CA brut (avant remises), et par personne qui les a accordées. */
function discountSummary(sales) {
  const out = { count: 0, total_cents: 0, gross_cents: 0, by: {} };
  sales.forEach((s) => {
    const d = Number(s.discount_cents) || 0;
    out.gross_cents += (Number(s.total_price_cents) || 0) + d;
    if (d <= 0) return;
    out.count += 1;
    out.total_cents += d;
    const who = String(s.discount_by || 'Non indiqué').replace(/ \(validé admin\)$/, '');
    if (!out.by[who]) out.by[who] = { count: 0, cents: 0 };
    out.by[who].count += 1;
    out.by[who].cents += d;
  });
  return out;
}

/** Cartes cadeaux de la période (Z) : vendues (dans le total encaissé) et utilisées (à part : déjà comptées le jour de leur achat). */
function giftSummary(sales) {
  const out = { sold_count: 0, sold_cents: 0, used_count: 0, used_cents: 0 };
  sales.forEach((s) => {
    const sold = Number(s.gift_sold_cents) || 0, used = Number(s.gift_cents) || 0;
    if (sold) { out.sold_count += 1; out.sold_cents += sold; }
    if (used) { out.used_count += 1; out.used_cents += used; }
  });
  return out;
}

router.get('/caisse/current-period', requireAdminOrBarber, wrap(async (req, res) => {
  const [[lastClosing]] = await pool.query(
    'SELECT period_end FROM cash_closings WHERE salon_id = ? ORDER BY period_end DESC LIMIT 1',
    [req.salon.id]
  );
  const periodStart = lastClosing ? lastClosing.period_end : null;

  const [sales] = await pool.query(
    periodStart
      ? 'SELECT s.*, b.name AS barber_name FROM sales s LEFT JOIN barbers b ON b.id = s.barber_id WHERE s.salon_id = ? AND s.created_at > ? ORDER BY s.created_at DESC'
      : 'SELECT s.*, b.name AS barber_name FROM sales s LEFT JOIN barbers b ON b.id = s.barber_id WHERE s.salon_id = ? ORDER BY s.created_at DESC',
    periodStart ? [req.salon.id, periodStart] : [req.salon.id]
  );

  const byMethod = {};
  const byBarber = {};
  let total = 0;
  sales.forEach((s) => {
    total += s.total_price_cents;
    addSaleToMethods(byMethod, s);
  });
  // Par coiffeur : ligne par ligne (celui qui a fait la prestation), pas tout le ticket à celui qui encaisse.
  const [lines] = sales.length ? await pool.query(
    `SELECT si.sale_id, si.barber_id, b.name AS barber_name, si.unit_price_cents, si.quantity
     FROM sale_items si JOIN sales s ON s.id = si.sale_id LEFT JOIN barbers b ON b.id = si.barber_id
     WHERE s.salon_id = ?` + (periodStart ? ' AND s.created_at > ?' : ''),
    periodStart ? [req.salon.id, periodStart] : [req.salon.id]
  ) : [[]];
  Object.values(zTotalsByBarber(sales, lines)).forEach((b) => {
    if (!byBarber[b.name]) byBarber[b.name] = { total_cents: 0, count: 0 };
    byBarber[b.name].total_cents += b.total_cents;
    byBarber[b.name].count += b.count;
  });

  res.json({
    ok: true,
    period_start: periodStart ? utcIso(periodStart) : null,
    total_cents: total,
    sales_count: sales.length,
    by_method: byMethod,
    by_barber: byBarber,
    discounts: discountSummary(sales),
    gift_cards: giftSummary(sales),
    // Fermeture automatique passée avec des ventes non clôturées : le dashboard affiche « Clôture Z en attente ».
    caisse_lock: await (async () => { const l = await getCaisseLock(req.salon.id, await getSettings(req.salon.id)); return l ? { reason: l.reason, message: l.message } : null; })()
  });
}));

/**
 * Cloture la periode ouverte actuelle - fige les chiffres dans
 * cash_closings. Accessible a l'admin ET aux coiffeurs connectes par
 * PIN (pendant les heures d'ouverture de la caisse). Si elle n'a pas été
 * faite avant la fermeture automatique, elle reste en attente : l'admin la
 * fait depuis le dashboard, ou débloque la caisse avec son mot de passe.
 */
router.post('/caisse/close', requireAdminOrBarber, wrap(async (req, res) => {
  const startingCashCents = Math.round(Number(req.body.starting_cash_cents));
  if (!Number.isFinite(startingCashCents) || startingCashCents < 0) {
    return res.status(400).json({ error: 'Le fond de caisse doit être renseigné (montant en euros, 0 ou plus).' });
  }

  // Qui clôture (nom du coiffeur qui a saisi son code, sinon "admin").
  let actorLabel = req.barberId ? 'coiffeur' : 'admin';
  if (req.body.closed_by_barber_id) {
    const [[verifiedBarber]] = await pool.query(
      'SELECT name FROM barbers WHERE id = ? AND salon_id = ?',
      [req.body.closed_by_barber_id, req.salon.id]
    );
    if (verifiedBarber) actorLabel = verifiedBarber.name;
  }

  // Calcul des totaux + enregistrement du Z sous le MÊME verrou que la
  // création d'une vente (lib/cashLock.js) : une vente ne peut plus
  // s'enregistrer entre le calcul et l'écriture - avant, elle pouvait être
  // datée avant la fin de période mais absente du Z (donc de tous les Z).
  let closingResult;
  try {
    closingResult = await withCashLock(req.salon.id, async (db) => {
      const [[lastClosing]] = await db.query(
        'SELECT period_end FROM cash_closings WHERE salon_id = ? ORDER BY period_end DESC LIMIT 1',
        [req.salon.id]
      );
      const periodStart = lastClosing ? lastClosing.period_end : null;

      const [sales] = await db.query(
        periodStart
          ? `SELECT s.id, s.payment_method, s.cash_cents, s.total_price_cents, s.barber_id, s.discount_cents, s.discount_by, s.gift_cents, s.gift_sold_cents, b.name AS barber_name
             FROM sales s LEFT JOIN barbers b ON b.id = s.barber_id
             WHERE s.salon_id = ? AND s.created_at > ?`
          : `SELECT s.id, s.payment_method, s.cash_cents, s.total_price_cents, s.barber_id, s.discount_cents, s.discount_by, s.gift_cents, s.gift_sold_cents, b.name AS barber_name
             FROM sales s LEFT JOIN barbers b ON b.id = s.barber_id
             WHERE s.salon_id = ?`,
        periodStart ? [req.salon.id, periodStart] : [req.salon.id]
      );

      if (sales.length === 0) {
        throw new HttpError(400, 'Aucune vente à clôturer sur cette période.');
      }

      const byMethod = {};
      let total = 0;
      sales.forEach((s) => {
        total += s.total_price_cents;
        addSaleToMethods(byMethod, s);
      });

      const [saleItems] = await db.query(
        periodStart
          ? `SELECT si.sale_id, si.barber_id, b.name AS barber_name, si.item_name, si.item_type, si.quantity, si.unit_price_cents, si.vat_rate
             FROM sale_items si JOIN sales s ON s.id = si.sale_id LEFT JOIN barbers b ON b.id = si.barber_id
             WHERE s.salon_id = ? AND s.created_at > ?`
          : `SELECT si.sale_id, si.barber_id, b.name AS barber_name, si.item_name, si.item_type, si.quantity, si.unit_price_cents, si.vat_rate
             FROM sale_items si JOIN sales s ON s.id = si.sale_id LEFT JOIN barbers b ON b.id = si.barber_id
             WHERE s.salon_id = ?`,
        periodStart ? [req.salon.id, periodStart] : [req.salon.id]
      );
      // Par coiffeur : ligne par ligne (celui qui a fait la prestation), pas tout le ticket à celui qui encaisse.
      const byBarber = zTotalsByBarber(sales, saleItems);
      const byItem = {};
      const vatRateFor = (itemType, snap) => {
        if (snap !== undefined && snap !== null) return Number(snap);
        const raw = itemType === 'service' ? req.salon.vat_rate_service
          : itemType === 'extra' ? req.salon.vat_rate_extra
          : req.salon.vat_rate_product;
        return (raw !== undefined && raw !== null && raw !== '') ? Number(raw) : 20;
      };
      // Ventilation TVA par taux (comme sur un vrai ticket Z de logiciel de
      // caisse) : CA TTC, HT et TVA pour chaque taux applique, plus le
      // total TVA - demande explicitement suite a un test de cloture.
      const byVatRate = {};
      saleItems.forEach((it) => {
        const rate = vatRateFor(it.item_type, it.vat_rate);
        const ttc = it.quantity * it.unit_price_cents;
        if (!byVatRate[rate]) byVatRate[rate] = { ttc_cents: 0 };
        byVatRate[rate].ttc_cents += ttc;
      });
      Object.keys(byVatRate).forEach((rate) => {
        const ttc = byVatRate[rate].ttc_cents;
        const ht = Math.round(ttc / (1 + Number(rate) / 100));
        byVatRate[rate].ht_cents = ht;
        byVatRate[rate].vat_cents = ttc - ht;
      });
      saleItems.forEach((it) => {
        if (!byItem[it.item_name]) byItem[it.item_name] = { quantity: 0, total_cents: 0 };
        byItem[it.item_name].quantity += it.quantity;
        byItem[it.item_name].total_cents += it.quantity * it.unit_price_cents;
      });

      const id = crypto.randomUUID();

      // Numerotation sequentielle exigee legalement - en cas de collision
      // (deux clotures lancees en meme temps, course tres improbable mais
      // possible), reessaie avec le numero suivant plutot que d'echouer,
      // grace a la contrainte d'unicite (salon_id, z_number) qui detecte
      // le conflit de facon fiable (contrairement a un simple SELECT MAX
      // avant l'ecriture, sujet a la meme course).
      let zNumber;
      for (let attempt = 0; attempt < 5; attempt++) {
        const [[{ maxZ }]] = await db.query(
          'SELECT COALESCE(MAX(z_number), 0) AS maxZ FROM cash_closings WHERE salon_id = ?',
          [req.salon.id]
        );
        zNumber = maxZ + 1;
        try {
          await db.query(
            `INSERT INTO cash_closings (id, salon_id, period_start, period_end, total_cents, sales_count, breakdown_json, z_number, starting_cash_cents, by_barber_json, by_item_json, vat_json, closed_by, discount_json, gift_json)
             VALUES (?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, req.salon.id, periodStart, total, sales.length, JSON.stringify(byMethod), zNumber, startingCashCents, JSON.stringify(byBarber), JSON.stringify(byItem), JSON.stringify(byVatRate), actorLabel, JSON.stringify(discountSummary(sales)), JSON.stringify(giftSummary(sales))]
          );
          break;
        } catch (err) {
          if (err.code === 'ER_DUP_ENTRY' && attempt < 4) continue;
          throw err;
        }
      }

      return { id, zNumber, total, salesCount: sales.length };
    });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  const { id, zNumber, total, salesCount } = closingResult;

  logActivity(req.salon.id, 'cash_closing', 'Clôture de caisse Z' + zNumber + ' (' + salesCount + ' vente' + (salesCount > 1 ? 's' : '') + ', ' + (total / 100).toFixed(2) + ' €, ' + actorLabel + ')');
  res.json({ ok: true, id, z_number: zNumber, total_cents: total, sales_count: salesCount });
}));

/**
 * Fond de caisse suggere pour la prochaine cloture : celui de la
 * derniere cloture (il reste physiquement dans le tiroir, donc reste
 * le meme sauf si quelqu'un le corrige manuellement).
 */
router.get('/caisse/suggested-float', requireAdminOrBarber, wrap(async (req, res) => {
  const [[lastClosing]] = await pool.query(
    'SELECT starting_cash_cents FROM cash_closings WHERE salon_id = ? ORDER BY period_end DESC LIMIT 1',
    [req.salon.id]
  );
  res.json({ ok: true, starting_cash_cents: lastClosing ? lastClosing.starting_cash_cents : 0 });
}));

/**
 * Recomptage du fond de caisse encore à confirmer (ou null). Appelée par la
 * caisse quand la page est rafraîchie : la session du coiffeur est alors
 * restaurée sans repasser par le code PIN, et la popup doit quand même se
 * réafficher tant que le recomptage n'est pas confirmé.
 */
router.get('/caisse/pending-recount', requireAdminOrBarber, wrap(async (req, res) => {
  res.json({ ok: true, pending_recount: await getPendingRecount(req.salon.id) });
}));

/**
 * Confirme le recomptage du fond de caisse le lendemain matin (premier
 * coiffeur connecte) - avec ou sans ecart constate. Journalise dans
 * tous les cas (conforme ou ecart), avec le montant precis si un ecart
 * est signale.
 */
router.post('/caisse/confirm-recount', requireAdminOrBarber, wrap(async (req, res) => {
  const closingId = String(req.body.closing_id || '');
  const actualCents = Math.round(Number(req.body.actual_cents));
  if (!closingId || !Number.isFinite(actualCents) || actualCents < 0) {
    return res.status(400).json({ error: 'Montant recompté invalide.' });
  }

  const [[closing]] = await pool.query(
    'SELECT z_number, starting_cash_cents, recount_confirmed_at FROM cash_closings WHERE id = ? AND salon_id = ?',
    [closingId, req.salon.id]
  );
  if (!closing) return res.status(404).json({ error: 'Clôture introuvable.' });
  // Déjà confirmé (double clic, double envoi) : succès sans rien modifier,
  // plutôt qu'une erreur qui laisserait croire que la validation a échoué.
  if (closing.recount_confirmed_at) return res.json({ ok: true, already_confirmed: true });

  let actorName = 'Admin';
  if (req.barberId) {
    const [[b]] = await pool.query('SELECT name FROM barbers WHERE id = ? AND salon_id = ?', [req.barberId, req.salon.id]);
    if (b) actorName = b.name;
  }

  await pool.query(
    'UPDATE cash_closings SET recount_confirmed_at = NOW(), recount_actual_cents = ?, recount_confirmed_by = ? WHERE id = ?',
    [actualCents, actorName, closingId]
  );

  const diffCents = actualCents - closing.starting_cash_cents;
  const zLabel = 'Z' + String(closing.z_number).padStart(3, '0');
  if (diffCents === 0) {
    logActivity(req.salon.id, 'cash_recount', 'Fond de caisse recompté par ' + actorName + ' (' + zLabel + ') — conforme : ' + (actualCents / 100).toFixed(2) + ' €');
  } else {
    const sign = diffCents > 0 ? '+' : '';
    logActivity(req.salon.id, 'cash_recount', 'Fond de caisse recompté par ' + actorName + ' (' + zLabel + ') — ÉCART constaté : ' + (actualCents / 100).toFixed(2) + ' € trouvés au lieu de ' + (closing.starting_cash_cents / 100).toFixed(2) + ' € attendus (' + sign + (diffCents / 100).toFixed(2) + ' €)');
  }

  res.json({ ok: true, diff_cents: diffCents });
}));

/**
 * Historique des clotures precedentes - reserve a l'admin (la caisse partagee, accessible
 * aux coiffeurs par PIN, ne l'affiche pas ; un coiffeur ne peut que voir le Z qu'il vient de faire).
 */
router.get('/caisse/closings', requireAdmin, wrap(async (req, res) => {
  const conditions = ['salon_id = ?'];
  const params = [req.salon.id];
  if (req.query.date_from) { conditions.push('period_end >= ?'); params.push(req.query.date_from + ' 00:00:00'); }
  if (req.query.date_to) { conditions.push('period_end <= ?'); params.push(req.query.date_to + ' 23:59:59'); }

  const [rows] = await pool.query(
    `SELECT * FROM cash_closings WHERE ${conditions.join(' AND ')} ORDER BY period_end DESC LIMIT 100`,
    params
  );
  res.json({
    ok: true,
    items: rows.map((r) => {
      let breakdown = {};
      try { breakdown = JSON.parse(r.breakdown_json || '{}'); } catch (e) { breakdown = {}; }
      return {
        id: r.id,
        z_number: r.z_number,
        period_start: r.period_start ? utcIso(r.period_start) : null,
        period_end: utcIso(r.period_end),
        total_cents: r.total_cents,
        sales_count: r.sales_count,
        closed_by: r.closed_by || null,
        breakdown
      };
    })
  });
}));

/**
 * Détail d'une clôture précise, avec le "grand total perpétuel" (cumul
 * de toutes les clôtures depuis la mise en service, jusqu'à celle-ci
 * incluse) - exigé par la réglementation française sur les logiciels de
 * caisse pour permettre la réconciliation lors d'un contrôle fiscal.
 */
router.get('/caisse/closings/:id', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT * FROM cash_closings WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Clôture introuvable' });

  const [[{ grandTotal }]] = await pool.query(
    'SELECT COALESCE(SUM(total_cents), 0) AS grandTotal FROM cash_closings WHERE salon_id = ? AND z_number <= ?',
    [req.salon.id, row.z_number]
  );

  let breakdown = {};
  try { breakdown = JSON.parse(row.breakdown_json || '{}'); } catch (e) { breakdown = {}; }
  let byBarber = {};
  try { byBarber = JSON.parse(row.by_barber_json || '{}'); } catch (e) { byBarber = {}; }
  let byItem = {};
  try { byItem = JSON.parse(row.by_item_json || '{}'); } catch (e) { byItem = {}; }
  let byVat = {};
  try { byVat = JSON.parse(row.vat_json || '{}'); } catch (e) { byVat = {}; }
  let discounts = null;
  try { discounts = row.discount_json ? JSON.parse(row.discount_json) : null; } catch (e) { discounts = null; }
  let giftCards = null;
  try { giftCards = row.gift_json ? JSON.parse(row.gift_json) : null; } catch (e) { giftCards = null; }

  res.json({
    ok: true,
    id: row.id,
    z_number: row.z_number,
    period_start: row.period_start ? utcIso(row.period_start) : null,
    period_end: utcIso(row.period_end),
    total_cents: row.total_cents,
    sales_count: row.sales_count,
    closed_by: row.closed_by || null,
    breakdown,
    by_barber: byBarber,
    by_item: byItem,
    by_vat: byVat,
    discounts,
    gift_cards: giftCards,
    starting_cash_cents: row.starting_cash_cents,
    grand_total_cents: Number(grandTotal)
  });
}));

module.exports = router;

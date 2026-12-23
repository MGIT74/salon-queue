const express = require('express');
const { pool, getSettings, setSettings, getCaisseLock, getPlatformSettings } = require('../db');
const { forceSend, sendTest, invalidateTransport, sendAppointmentConfirmation, sendAppointmentReminder, sendAppointmentCancelledByAdmin, sendAppointmentRescheduled, sendTurnSoon, sendSalonClosureNotice, sendClientVerificationEmail } = require('../lib/mailer');
const requireAdmin = require('../middleware/auth');
const { logActivity } = require('../lib/activityLog');
const sms = require('../lib/sms');
const { getSmsCredits } = require('../lib/smsCredits');
const { wrap } = require('../lib/wrap');
const { getVatRates, TABLES: VAT_TABLES } = require('../lib/vat');
const crypto = require('crypto');

const router = express.Router();

const EDITABLE = [
  'salon_name', 'notify_before_min', 'logo_url', 'gift_tile_image_url', 'loyalty_card_image_url', 'gift_card_image_url', 'timezone',
  'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from',
  'client_emails_paused',
  'sms_reminder_enabled', 'sms_sender', 'sms_reminder_template', 'sms_strip_accents',
  'printer_connection_type', 'printer_ip', 'printer_model',
  'tpe_print_mode',
  'email_tpl_confirmation_subject', 'email_tpl_confirmation_body',
  'email_tpl_reminder_subject', 'email_tpl_reminder_body',
  'email_tpl_cancelled_subject', 'email_tpl_cancelled_body',
  'email_tpl_rescheduled_subject', 'email_tpl_rescheduled_body',
  'email_tpl_turn_soon_subject', 'email_tpl_turn_soon_body',
  'email_tpl_closure_subject', 'email_tpl_closure_body',
  'email_tpl_signup_subject', 'email_tpl_signup_body',
  'accent_color', 'login_image_url',
  'color_cat_service', 'color_cat_extra', 'color_cat_product',
  'caisse_inactivity_seconds', 'caisse_reopen_hour', 'discount_admin_pct', 'currency', 'salon_website_url',
  'caisse_open_enabled', 'caisse_open_hour', 'caisse_close_enabled', 'caisse_close_hour', 'extra_from_hour', 'extra_to_hour',
  'rdv_slot_step_min', 'rdv_min_lead_min', 'rdv_max_advance_days',
  'rdv_buffer_min', 'rdv_cancel_deadline_min', 'rdv_prep_alert_min',
  // Timer : commencer la prestation d'un client avec RDV X min avant son heure (salon + reglage par coiffeur).
  'timer_early_enabled', 'timer_early_min', 'timer_early_barbers',
  // Informations légales (ticket de caisse) - voir CGI / loi anti-fraude TVA.
  'legal_address', 'legal_phone', 'legal_email', 'legal_website',
  'legal_siret', 'legal_vat_number', 'legal_form', 'legal_share_capital',
  'legal_rcs_city', 'legal_naf_code', 'legal_register_number',
  // TVA par catégorie - un taux pour les prestations, un pour les
  // suppléments, un pour les produits (jamais par article individuel).
  'vat_rate_service', 'vat_rate_extra', 'vat_rate_product'
];

// Force la réouverture immédiate de la caisse (annule le verrouillage
// jusqu'au lendemain habituel), sans attendre l'heure de réouverture
// configurée. Se réactive normalement à la prochaine clôture.
const { verifyOwnerPassword } = require('../middleware/auth');
const { isBlocked, recordFailure, recordSuccess } = require('../middleware/rateLimiter');

/**
 * "Forcer l'ouverture" (caisse.html) verifie le mot de passe admin,
 * mais avec sa PROPRE cle de blocage - jamais celle de requireAdmin
 * (utilisee par le Dashboard a CHAQUE appel, puisque le mot de passe y
 * est renvoye sur chaque requete). Sans cette separation, des essais
 * rates ici (ex. un coiffeur qui devine) finiraient par bloquer
 * l'admin lui-meme sur le Dashboard, depuis le meme reseau/IP du
 * salon - bug reellement constate.
 */
router.post('/caisse/force-open', wrap(async (req, res) => {
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
  const rlKey = 'admin-forceopen:' + req.ownerId + ':' + ip;
  const retryAfterSec = isBlocked(rlKey);
  if (retryAfterSec) {
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({ error: 'Trop de tentatives, réessayez dans ' + Math.ceil(retryAfterSec / 60) + ' min.' });
  }
  const given = req.get('X-Admin-Password') || '';
  const ok = await verifyOwnerPassword(req.salon, given);
  if (!ok) {
    recordFailure(rlKey);
    return res.status(401).json({ error: 'Mot de passe incorrect' });
  }
  recordSuccess(rlKey);

  await setSettings(req.salon.id, { caisse_force_reopen_at: new Date().toISOString() });
  logActivity(req.salon.id, 'caisse_force_open', 'Caisse déverrouillée manuellement (mot de passe admin)');
  res.json({ ok: true });
}));

// ---- TVA nommées ----
router.get('/vat-rates', requireAdmin, wrap(async (req, res) => {
  const rates = await getVatRates(req.salon.id);
  const usage = {};
  for (const table of Object.values(VAT_TABLES)) {
    const [rows] = await pool.query(`SELECT vat_rate_id, COUNT(*) AS n FROM ${table} WHERE salon_id = ? AND deleted_at IS NULL AND vat_rate_id IS NOT NULL GROUP BY vat_rate_id`, [req.salon.id]);
    rows.forEach((r) => { usage[r.vat_rate_id] = (usage[r.vat_rate_id] || 0) + Number(r.n); });
  }
  res.json({ ok: true, rates: rates.map((r) => Object.assign({}, r, { article_count: usage[r.id] || 0 })) });
}));

// Remplace la liste complète : { rates: [{ id?, name, rate }] }. Les taux
// absents de la liste sont supprimés ; leurs articles repassent sur le
// premier taux de la liste.
router.put('/vat-rates', requireAdmin, wrap(async (req, res) => {
  const input = Array.isArray(req.body.rates) ? req.body.rates : null;
  if (!input || !input.length) return res.status(400).json({ error: 'Au moins un taux de TVA est requis' });
  if (input.length > 20) return res.status(400).json({ error: '20 taux maximum' });
  const clean = [];
  for (const r of input) {
    const name = String(r.name || '').trim().slice(0, 100);
    const rate = Number(String(r.rate).replace(',', '.'));
    if (!name) return res.status(400).json({ error: 'Chaque TVA doit avoir un nom' });
    if (r.rate === '' || r.rate === null || r.rate === undefined || !Number.isFinite(rate) || rate < 0 || rate > 100) {
      return res.status(400).json({ error: 'Le taux de TVA doit être un pourcentage entre 0 et 100' });
    }
    clean.push({ id: typeof r.id === 'string' ? r.id : null, name, rate: Math.round(rate * 100) / 100 });
  }
  const existing = await getVatRates(req.salon.id);
  const existingIds = new Set(existing.map((r) => r.id));
  const keepIds = new Set();
  const finalList = clean.map((r) => {
    const id = r.id && existingIds.has(r.id) && !keepIds.has(r.id) ? r.id : crypto.randomUUID();
    keepIds.add(id);
    return Object.assign({}, r, { id });
  });
  const removed = existing.filter((r) => !keepIds.has(r.id)).map((r) => r.id);
  for (let i = 0; i < finalList.length; i++) {
    const r = finalList[i];
    await pool.query(
      'INSERT INTO vat_rates (id, salon_id, name, rate, sort_order) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), rate = VALUES(rate), sort_order = VALUES(sort_order)',
      [r.id, req.salon.id, r.name, r.rate, i]
    );
  }
  if (removed.length) {
    for (const table of Object.values(VAT_TABLES)) {
      await pool.query(`UPDATE ${table} SET vat_rate_id = ? WHERE salon_id = ? AND vat_rate_id IN (?)`, [finalList[0].id, req.salon.id, removed]);
    }
    await pool.query('DELETE FROM vat_rates WHERE salon_id = ? AND id IN (?)', [req.salon.id, removed]);
  }
  logActivity(req.salon.id, 'settings_vat', 'TVA mise à jour : ' + finalList.map((r) => r.name + ' ' + r.rate + ' %').join(', '));
  res.json({ ok: true, rates: await getVatRates(req.salon.id) });
}));

router.get('/', requireAdmin, wrap(async (req, res) => {
  const s = await getSettings(req.salon.id);
  // Le mot de passe SMTP n'est jamais renvoyé en clair : on indique
  // seulement s'il est renseigné.
  res.json({
    ok: true,
    settings: Object.assign({}, s, { smtp_pass: undefined }),
    smtp_pass_set: Boolean(s.smtp_pass)
  });
}));

router.put('/', requireAdmin, wrap(async (req, res) => {
  const patch = {};
  EDITABLE.forEach((k) => {
    if (req.body[k] !== undefined && req.body[k] !== null) patch[k] = req.body[k];
  });
  // Validation stricte des réglages numériques pour éviter les boucles infinies
  // et les valeurs impossibles injectées par une requête API.
  const limits = {
    rdv_slot_step_min: [1, 120], rdv_min_lead_min: [0, 10080],
    rdv_max_advance_days: [0, 730], rdv_buffer_min: [0, 480],
    rdv_cancel_deadline_min: [0, 10080], rdv_prep_alert_min: [0, 1440],
    notify_before_min: [0, 10080], caisse_inactivity_seconds: [0, 86400],
    caisse_reopen_hour: [0, 23], smtp_port: [1, 65535], timer_early_min: [0, 240],
    discount_admin_pct: [0, 100]
  };
  for (const [key, bounds] of Object.entries(limits)) {
    if (patch[key] === undefined) continue;
    const value = Number(patch[key]);
    if (!Number.isSafeInteger(value) || value < bounds[0] || value > bounds[1] ||
        String(patch[key]).trim() === '') {
      return res.status(400).json({ error: 'Valeur invalide pour ' + key });
    }
    patch[key] = String(value);
  }
  // Timer en avance : interrupteur du salon '0'/'1', et par coiffeur { id: { mode: 'salon'|'custom'|'off', min } }.
  if (patch.timer_early_enabled !== undefined) patch.timer_early_enabled = (patch.timer_early_enabled === true || String(patch.timer_early_enabled) === '1') ? '1' : '0';
  if (patch.timer_early_barbers !== undefined) {
    let raw = patch.timer_early_barbers;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw || '{}'); } catch (e) { return res.status(400).json({ error: 'Réglage du timer invalide' }); } }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return res.status(400).json({ error: 'Réglage du timer invalide' });
    const clean = {};
    for (const [id, v] of Object.entries(raw).slice(0, 200)) {
      if (!/^[\w-]{1,64}$/.test(id) || !v || typeof v !== 'object') continue;
      const mode = ['salon', 'custom', 'off'].includes(v.mode) ? v.mode : 'salon';
      const min = Number(v.min);
      if (mode === 'custom' && (!Number.isSafeInteger(min) || min < 0 || min > 240)) return res.status(400).json({ error: 'Minutes du timer invalides (0 à 240)' });
      if (mode !== 'salon') clean[id] = mode === 'custom' ? { mode, min } : { mode };
    }
    patch.timer_early_barbers = JSON.stringify(clean);
  }

  // Couleurs des 3 menus (prestation, supplément, produit) : #rrggbb, ou vide = couleur par défaut.
  for (const k of ['color_cat_service', 'color_cat_extra', 'color_cat_product']) {
    if (patch[k] === undefined) continue;
    const v = String(patch[k]).trim().toLowerCase();
    if (v && !/^#[0-9a-f]{6}$/.test(v)) return res.status(400).json({ error: 'Couleur invalide (ex. #0a84ff)' });
    patch[k] = v;
  }

  // Champ mot de passe laissé vide = on conserve l'ancien
  if (patch.smtp_pass === '') delete patch.smtp_pass;

  // Un fuseau invalide planterait silencieusement tous les calculs
  // d'heure de salon (créneaux, clôtures, "en poste") - on vérifie que
  // c'est un identifiant IANA reconnu avant de l'accepter.
  // Même précaution que pour les photos du catalogue (catalog.js) :
  // cette valeur est ensuite injectée dans un style="background:url(...)"
  // côté page de connexion - format strictement restreint.
  const SAFE_IMAGE_URL = /^(data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+|https:\/\/[^\s"'<>]+)$/i;
  if (patch.login_image_url && !SAFE_IMAGE_URL.test(patch.login_image_url)) {
    return res.status(400).json({ error: "Format d'image invalide" });
  }

  // Site du salon (redirection apres une prise de RDV en ligne) : vide, ou une adresse http(s) - jamais javascript: ou autre.
  if (patch.salon_website_url !== undefined) {
    let u = String(patch.salon_website_url).trim();
    if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
    if (u && (!/^https?:\/\/[^\s"'<>]+\.[^\s"'<>]+$/i.test(u) || u.length > 300)) return res.status(400).json({ error: 'Lien du site invalide (ex. https://monsalon.fr)' });
    patch.salon_website_url = u;
  }

  // Pause des messages aux clients (transition depuis un autre logiciel) : '1' = aucun email ni SMS automatique.
  if (patch.client_emails_paused !== undefined) patch.client_emails_paused = (patch.client_emails_paused === true || String(patch.client_emails_paused) === '1') ? '1' : '0';

  // Horaires de la caisse : interrupteurs '0'/'1' et heures HH:MM ; la fermeture doit suivre l'ouverture.
  ['caisse_open_enabled', 'caisse_close_enabled'].forEach((k) => {
    if (patch[k] !== undefined) patch[k] = (patch[k] === true || String(patch[k]) === '1') ? '1' : '0';
  });
  for (const k of ['caisse_open_hour', 'caisse_close_hour']) {
    if (patch[k] !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch[k]))) {
      return res.status(400).json({ error: 'Heure invalide (format HH:MM)' });
    }
  }
  // Plage des RDV extra (équipe) : HH:MM, vide = pas de limite propre (6:00 – minuit) ; « de » avant « à ».
  for (const k of ['extra_from_hour', 'extra_to_hour']) {
    if (patch[k] !== undefined && patch[k] !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch[k]))) {
      return res.status(400).json({ error: 'Heure des RDV extra invalide (format HH:MM)' });
    }
  }
  if (patch.extra_from_hour && patch.extra_to_hour && patch.extra_to_hour <= patch.extra_from_hour) {
    return res.status(400).json({ error: 'RDV extra : l\'heure de fin doit être après l\'heure de début.' });
  }
  if (patch.caisse_open_enabled === '1' && patch.caisse_close_enabled === '1' && patch.caisse_open_hour && patch.caisse_close_hour &&
      patch.caisse_close_hour <= patch.caisse_open_hour) {
    return res.status(400).json({ error: 'L\'heure de fermeture doit être après l\'heure d\'ouverture.' });
  }

  if (patch.timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: patch.timezone }); }
    catch (e) { return res.status(400).json({ error: 'Fuseau horaire invalide' }); }
  }

  // Un expéditeur sans adresse email valide n'est pas un en-tête From
  // exploitable — les fournisseurs comme Gmail rejettent silencieusement
  // ces messages. On corrige automatiquement en y accolant l'email
  // authentifié.
  if (patch.smtp_from && !patch.smtp_from.includes('@')) {
    const existing = await getSettings(req.salon.id);
    const email = patch.smtp_user || existing.smtp_user;
    if (email) patch.smtp_from = `${patch.smtp_from} <${email}>`;
  }

  // Rappel SMS : interrupteurs en '0'/'1', expediteur Brevo (11 car. alphanumeriques), texte borne.
  ['sms_reminder_enabled', 'sms_strip_accents'].forEach((k) => {
    if (patch[k] !== undefined) patch[k] = (patch[k] === true || patch[k] === '1' || patch[k] === 1 || patch[k] === 'true') ? '1' : '0';
  });
  if (patch.sms_sender !== undefined) {
    const cleaned = sms.stripAccents(String(patch.sms_sender)).replace(/[^A-Za-z0-9]/g, '').slice(0, 11);
    if (String(patch.sms_sender).trim() && cleaned.length < 3) {
      return res.status(400).json({ error: "Nom d'expéditeur SMS invalide (3 à 11 lettres ou chiffres, sans espace)" });
    }
    patch.sms_sender = cleaned;
  }
  if (patch.sms_reminder_template !== undefined) {
    patch.sms_reminder_template = String(patch.sms_reminder_template).slice(0, 480);
    // Message identique au message par defaut : on ne le fige pas, il suit les futures mises a jour.
    if (patch.sms_reminder_template.trim() === sms.DEFAULT_TEMPLATE) patch.sms_reminder_template = '';
  }

  // Un SIRET mal formé ne serait détecté qu'au moment de l'impression
  // d'un ticket - vaut mieux prévenir tout de suite (14 chiffres).
  if (patch.legal_siret && !/^\d{14}$/.test(patch.legal_siret.replace(/\s/g, ''))) {
    return res.status(400).json({ error: 'Le SIRET doit comporter exactement 14 chiffres' });
  }

  // Les 3 taux de TVA doivent être des pourcentages plausibles - un
  // taux invalide fausserait silencieusement le calcul HT/TVA de
  // chaque ticket imprimé.
  for (const k of ['vat_rate_service', 'vat_rate_extra', 'vat_rate_product']) {
    if (patch[k] !== undefined && patch[k] !== '') {
      const n = Number(patch[k]);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        return res.status(400).json({ error: 'Le taux de TVA doit être un pourcentage entre 0 et 100' });
      }
    }
  }

  await setSettings(req.salon.id, patch);
  invalidateTransport(req.salon.id);

  // Le nom du salon (Réglages) et salons.name (utilisé dans "Mes salons"
  // et la liste des enseignes du super admin) ne se synchronisaient
  // qu'à la création, puis divergeaient silencieusement. On les garde
  // désormais alignés, sans toucher au nom de l'ENSEIGNE (owners.name),
  // volontairement distinct — une même enseigne peut avoir plusieurs
  // salons portant des noms différents.
  if (patch.salon_name) {
    await pool.query('UPDATE salons SET name = ? WHERE id = ?', [patch.salon_name, req.salon.id]);
  }

  res.json({ ok: true, smtp_from: patch.smtp_from });
}));

/**
 * SMS : etat pour l'ecran Reglages > SMS - autorisation donnee par le super
 * admin, solde de credits, et les derniers SMS (envoye / non envoye...).
 */
router.get('/sms', requireAdmin, wrap(async (req, res) => {
  const c = await getSmsCredits(req.salon.id);
  const onlyBlocked = req.query.only === 'no_credit';
  const [log] = await pool.query(
    `SELECT kind, client_name, phone, sender, message, segments, status, error, scheduled_at, sent_at, updated_at
     FROM sms_log WHERE salon_id = ?` + (onlyBlocked ? " AND status = 'no_credit'" : '') + ` ORDER BY updated_at DESC LIMIT 200`, [req.salon.id]);
  const [[blocked]] = await pool.query(
    "SELECT COUNT(*) AS n FROM sms_log WHERE salon_id = ? AND status = 'no_credit' AND created_at >= DATE_FORMAT(NOW(), '%Y-%m-01')", [req.salon.id]);
  const [[counts]] = await pool.query(
    `SELECT SUM(status = 'sent') AS sent, SUM(status = 'no_credit') AS no_credit, SUM(status = 'failed') AS failed
     FROM sms_log WHERE salon_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`, [req.salon.id]);
  res.json({
    ok: true,
    permitted: Boolean(c.sms_enabled),
    credits_granted: c.credits_granted,
    credits_monthly: c.credits_monthly,
    credits_bonus: c.credits_bonus,
    credits_used: c.credits_used,
    credits_remaining: Math.max(0, c.credits_granted - c.credits_used),
    last_30_days: { sent: Number(counts.sent || 0), no_credit: Number(counts.no_credit || 0), failed: Number(counts.failed || 0) },
    blocked_this_month: Number(blocked.n),
    default_template: sms.DEFAULT_TEMPLATE,
    log
  });
}));

/**
 * Envoi d'un SMS de test au numero saisi (comme l'email de test). Le SMS est
 * reel : il apparait dans l'historique (etiquette "Test") et consomme les
 * credits du salon, comme un rappel. Limite a 5 essais par heure et par salon.
 */
const smsTestHits = new Map();
router.post('/sms/test', requireAdmin, wrap(async (req, res) => {
  const phone = sms.normalizePhone(req.body.to);
  if (!phone) return res.status(400).json({ error: 'Numero de telephone invalide (ex : 06 12 34 56 78)' });
  const c = await getSmsCredits(req.salon.id);
  if (!c.sms_enabled) return res.status(403).json({ error: "Les SMS ne sont pas actives pour votre salon." });
  const now = Date.now();
  const hits = (smsTestHits.get(req.salon.id) || []).filter(t => now - t < 3600000);
  if (hits.length >= 5) return res.status(429).json({ error: 'Trop de tests : 5 par heure maximum.' });
  const s = await getSettings(req.salon.id);
  const salonName = s.salon_name || req.salon.name;
  const sender = sms.sanitizeSender(s.sms_sender, salonName);
  const message = sms.buildMessage(s.sms_reminder_template, {
    client_name: 'Test', date: 'demain', heure: '14h30', salon: salonName,
    coiffeur: 'Karim'
  }, { stripAccents: s.sms_strip_accents !== '0' });
  const planned = sms.countSegments(message);
  if (Number(c.credits_granted) - Number(c.credits_used) < planned) {
    return res.status(402).json({ error: 'Plus de credits SMS : envoi du test impossible.' });
  }
  hits.push(now); smsTestHits.set(req.salon.id, hits);
  try {
    const r = await sms.sendTestSms({ phone, sender, message });
    const segments = Math.min(10, Math.max(1, Number(r.segments) || planned));
    await pool.query(
      `INSERT INTO sms_log (id, salon_id, appointment_id, kind, client_name, phone, sender, message, segments, attempts, status, provider_message_id, sent_at)
       VALUES (UUID(), ?, NULL, 'test', 'Test', ?, ?, ?, ?, 1, 'sent', ?, NOW())`,
      [req.salon.id, phone, sender, message, segments, String(r.messageId || '').slice(0, 100) || null]
    );
    await pool.query('UPDATE sms_credits SET credits_used = credits_used + ? WHERE salon_id = ?', [segments, req.salon.id]);
    res.json({ ok: true, sent: true, sender, message, segments });
  } catch (err) {
    await pool.query(
      `INSERT INTO sms_log (id, salon_id, appointment_id, kind, client_name, phone, sender, message, segments, attempts, status, error)
       VALUES (UUID(), ?, NULL, 'test', 'Test', ?, ?, ?, ?, 1, 'failed', ?)`,
      [req.salon.id, phone, sender, message, planned, String(err.message).slice(0, 500)]
    ).catch(() => {});
    res.status(400).json({ error: "Envoi du test impossible : " + err.message });
  }
}));

/** Apercu du message (exemple) + nombre de credits qu'il coutera - meme code que l'envoi reel. */
router.post('/sms/preview', requireAdmin, wrap(async (req, res) => {
  const s = await getSettings(req.salon.id);
  const strip = req.body.strip_accents === undefined ? s.sms_strip_accents !== '0' : Boolean(req.body.strip_accents);
  const message = sms.buildMessage(req.body.template, {
    client_name: 'Thomas Martin', date: 'samedi 17 octobre', heure: '14h30', salon: s.salon_name || req.salon.name,
    coiffeur: 'Karim'
  }, { stripAccents: strip });
  res.json({ ok: true, message, length: [...message].length, segments: sms.countSegments(message) });
}));

router.post('/smtp/test', requireAdmin, wrap(async (req, res) => {
  const to = req.body.to;
  if (!to) return res.status(400).json({ error: 'Adresse de destination requise' });
  try {
    await sendTest(req.salon.id, to);
    res.json({ ok: true, sent: true });
  } catch (err) {
    // Message utilisateur utile ici (échec SMTP configuré par l'admin,
    // ex: "authentification refusée") - pas un détail interne.
    res.status(400).json({ error: 'Envoi du test impossible : ' + err.message });
  }
}));

/**
 * Envoi de test pour un ou plusieurs des 5 modèles d'emails
 * automatiques, avec des données d'exemple - permet de vérifier le
 * rendu (personnalisé ou par défaut) sans avoir à créer un vrai RDV.
 * Chaque type est essayé indépendamment, un échec sur l'un n'empêche
 * pas les autres.
 */
router.post('/email-templates/test', requireAdmin, wrap(async (req, res) => {
  const to = req.body.to;
  const types = Array.isArray(req.body.types) ? req.body.types : [];
  if (!to) return res.status(400).json({ error: 'Adresse de destination requise' });
  if (!types.length) return res.status(400).json({ error: 'Sélectionnez au moins un modèle à tester' });

  const sampleInfo = {
    clientName: 'Jean Dupont',
    when: 'vendredi 28 août à 15h30',
    serviceName: 'Coupe + Barbe',
    barberName: 'Alex',
    cancelUrl: 'https://' + req.get('host') + '/rdv.html?salon=' + (req.salon.slug || '') + '&cancel=exemple',
    reason: 'travaux',
    startDate: '2026-08-28',
    endDate: '2026-08-28'
  };

  const senders = {
    confirmation: () => sendAppointmentConfirmation(req.salon.id, to, sampleInfo),
    reminder: () => sendAppointmentReminder(req.salon.id, to, sampleInfo),
    cancelled: () => sendAppointmentCancelledByAdmin(req.salon.id, to, sampleInfo),
    rescheduled: () => sendAppointmentRescheduled(req.salon.id, to, sampleInfo),
    'turn-soon': () => sendTurnSoon(req.salon.id, to, sampleInfo.clientName, 12),
    closure: () => sendSalonClosureNotice(req.salon.id, to, sampleInfo),
    signup: () => sendClientVerificationEmail(req.salon.id, to, 'https://' + req.get('host') + '/compte.html?salon=' + (req.salon.slug || '') + '&verify=exemple')
  };

  const results = {};
  for (const type of types) {
    if (!senders[type]) { results[type] = { ok: false, error: 'Type inconnu' }; continue; }
    try {
      await forceSend(() => senders[type]());   // test de l'admin sur sa propre adresse : jamais bloque par la pause
      results[type] = { ok: true };
    } catch (err) {
      results[type] = { ok: false, error: err.message };
    }
  }

  res.json({ ok: true, results });
}));

// Réglages publics utiles à la borne (nom du salon uniquement)
router.get('/public', wrap(async (req, res) => {
  const s = await getSettings(req.salon.id);
  const caisseLock = await getCaisseLock(req.salon.id, s);
  const caisseLockedUntil = caisseLock ? (caisseLock.until ? caisseLock.until.toISOString() : 'z_pending') : null;
  // Utilisée par l'écran de connexion "générique" (aucun salon précis
  // dans l'URL) - distincte de login_image_url ci-dessous, propre à
  // CE salon (utilisée elle sur la page de connexion CLIENT du salon).
  const platform = await getPlatformSettings();
  // Le pont est actif dès qu'une clé a été générée - aucun interrupteur
  // séparé à cocher (voir /api/tpe/charge, même logique).
  const [[bridgeKey]] = await pool.query('SELECT 1 FROM bridge_keys WHERE salon_id = ?', [req.salon.id]);

  res.json({
    ok: true,
    platform_login_image_url: platform.login_image_url || null,
    salon_name: s.salon_name || req.salon.name || '',   // vrai nom du salon, jamais un nom générique
    logo_url: s.logo_url || null,
    gift_tile_image_url: s.gift_tile_image_url || null,
    loyalty_card_image_url: s.loyalty_card_image_url || null,
    gift_card_image_url: s.gift_card_image_url || null,
    caisse_inactivity_seconds: s.caisse_inactivity_seconds ? Number(s.caisse_inactivity_seconds) : 15,
    caisse_reopen_hour: s.caisse_reopen_hour || '00:00',
    // Remise en caisse : au-delà de ce pourcentage du ticket, le mot de passe admin est demandé (20 % par défaut).
    discount_admin_pct: s.discount_admin_pct === undefined || s.discount_admin_pct === '' ? 20 : Number(s.discount_admin_pct),
    currency: s.currency || 'EUR',
    website_url: s.salon_website_url || null,
    rdv_slot_step_min: s.rdv_slot_step_min ? Number(s.rdv_slot_step_min) : 15,
    rdv_min_lead_min: s.rdv_min_lead_min ? Number(s.rdv_min_lead_min) : 0,
    rdv_max_advance_days: s.rdv_max_advance_days ? Number(s.rdv_max_advance_days) : 0,
    rdv_buffer_min: s.rdv_buffer_min ? Number(s.rdv_buffer_min) : 0,
    rdv_cancel_deadline_min: s.rdv_cancel_deadline_min ? Number(s.rdv_cancel_deadline_min) : 0,
    rdv_prep_alert_min: s.rdv_prep_alert_min ? Number(s.rdv_prep_alert_min) : 0,
    // Timer en avance (par defaut : active, 10 min avant l'heure du RDV).
    timer_early_enabled: s.timer_early_enabled === undefined ? true : String(s.timer_early_enabled) === '1',
    timer_early_min: s.timer_early_min === undefined || s.timer_early_min === '' ? 10 : Number(s.timer_early_min),
    timer_early_barbers: (() => { try { return JSON.parse(s.timer_early_barbers || '{}'); } catch (e) { return {}; } })(),
    accent_color: s.accent_color || null,
    // Couleurs des 3 menus (cartes, onglets, étiquettes de l'agenda).
    cat_colors: {
      service: s.color_cat_service || '#0a84ff',
      extra: s.color_cat_extra || '#bf5af2',
      product: s.color_cat_product || '#30d158'
    },
    login_image_url: s.login_image_url || null,
    timezone: s.timezone || 'Europe/Paris',
    legal: {
      address: s.legal_address || '',
      phone: s.legal_phone || '',
      email: s.legal_email || '',
      website: s.legal_website || '',
      siret: s.legal_siret || '',
      vat_number: s.legal_vat_number || '',
      legal_form: s.legal_form || '',
      share_capital: s.legal_share_capital || '',
      rcs_city: s.legal_rcs_city || '',
      naf_code: s.legal_naf_code || '',
      register_number: s.legal_register_number || ''
    },
    vat_rates: {
      service: s.vat_rate_service !== undefined && s.vat_rate_service !== '' ? Number(s.vat_rate_service) : 20,
      extra: s.vat_rate_extra !== undefined && s.vat_rate_extra !== '' ? Number(s.vat_rate_extra) : 20,
      product: s.vat_rate_product !== undefined && s.vat_rate_product !== '' ? Number(s.vat_rate_product) : 20
    },
    // TPE : la caisse a besoin de savoir si elle doit passer par le pont
    // local au lieu de l'API serveur directe - l'IP du terminal n'est
    // joignable que depuis le réseau du salon, jamais depuis le serveur
    // cloud. Actif dès qu'une clé de pont existe, pas un réglage à part.
    tpe_bridge_url: bridgeKey ? '1' : null,
    tpe_print_mode: s.tpe_print_mode === 'text' ? 'text' : 'escpos',
    caisse_locked_until: caisseLockedUntil,
    caisse_lock_reason: caisseLock ? caisseLock.reason : null,
    caisse_lock_message: caisseLock ? caisseLock.message : null
  });
}));

module.exports = router;

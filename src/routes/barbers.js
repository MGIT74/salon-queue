const express = require('express');
const { bestFillTable, dayFreeValue } = require('../lib/freeGapValue');
const { serviceNameSql } = require('../lib/extrasOnly');
const crypto = require('crypto');
const { pool, getSettings, parisLocalToUtcDate } = require('../db');
const { activeBarberCount } = require('../lib/queueMath');
const { getPendingRecount } = require('../lib/pendingRecount');
const requireAdmin = require('../middleware/auth');
const { loginRateLimiter } = require('../middleware/rateLimiter');
const { logActivity } = require('../lib/activityLog');
const { wrap } = require('../lib/wrap');
const { serviceLineTransfers, applyTransfers, salesRevenueByBarber } = require('../lib/lineAttribution');
const leaveDays = require('../lib/leaveDays');

const router = express.Router();
const readCache = require('../lib/readCache');

function stripSecrets(b) {
  var out = Object.assign({}, b);
  out.has_pin = Boolean(out.pin_code);
  delete out.pin_code;
  return out;
}

// Comme pour les images du catalogue (catalog.js) : la photo du coiffeur
// est injectée dans un style="background:url(...)" sans échappement
// complet côté front - on restreint ici strictement le format accepté.
const SAFE_PHOTO_URL = /^(data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+|https:\/\/[^\s"'<>]+)$/i;
function isSafePhotoUrl(url) {
  return typeof url === 'string' && SAFE_PHOTO_URL.test(url);
}

// Liste publique des coiffeurs (≈17 requêtes SQL), lue par chaque écran toutes les 4 s : calcul partagé 1,5 s
// entre les écrans du salon, vidé à chaque action du salon (src/lib/readCache.js).
async function barbersList(req) {
  const sql = req.query.all === '1'
    ? 'SELECT * FROM barbers WHERE salon_id = ? AND deleted_at IS NULL ORDER BY sort_order, name'
    : 'SELECT * FROM barbers WHERE salon_id = ? AND active = 1 ORDER BY sort_order, name';
  const [barbers] = await pool.query(sql, [req.salon.id]);
  const [schedules] = await pool.query(
    `SELECT bs.* FROM barber_schedules bs
     JOIN barbers b ON b.id = bs.barber_id
     WHERE b.salon_id = ?`,
    [req.salon.id]
  );
  const [breaks] = await pool.query(
    `SELECT bb.* FROM barber_breaks bb
     JOIN barbers b ON b.id = bb.barber_id
     WHERE b.salon_id = ?`,
    [req.salon.id]
  );
  const [svcExcl] = await pool.query(
    `SELECT bse.* FROM barber_service_exclusions bse
     JOIN barbers b ON b.id = bse.barber_id WHERE b.salon_id = ?`,
    [req.salon.id]
  );
  // Tarifs personnalises (prix / duree propres a un coiffeur) : publics, comme les prix du catalogue.
  const [svcOvr] = await pool.query(
    `SELECT p.barber_id, p.service_id, p.price_cents, p.duration_min FROM barber_service_prices p
     JOIN barbers b ON b.id = p.barber_id WHERE b.salon_id = ?`, [req.salon.id]);
  const [extOvr] = await pool.query(
    `SELECT p.barber_id, p.extra_id, p.price_cents, p.duration_min FROM barber_extra_prices p
     JOIN barbers b ON b.id = p.barber_id WHERE b.salon_id = ?`, [req.salon.id]);
  const ovrMap = (rows, bid, key) => {
    const m = {};
    rows.filter((r) => r.barber_id === bid).forEach((r) => {
      const o = {};
      if (r.price_cents !== null) o.price_cents = Number(r.price_cents);
      if (r.duration_min !== null) o.duration_min = Number(r.duration_min);
      if (Object.keys(o).length) m[r[key]] = o;
    });
    return m;
  };
  const [extExcl] = await pool.query(
    `SELECT bee.* FROM barber_extra_exclusions bee
     JOIN barbers b ON b.id = bee.barber_id WHERE b.salon_id = ?`,
    [req.salon.id]
  );

  const settings = await getSettings(req.salon.id);
  const tz = settings.timezone || 'Europe/Paris';

  // Heure de salon actuelle (jour + minutes depuis minuit) pour
  // déterminer si un coiffeur est actuellement en pause — le kiosk
  // s'appuie sur ce booléen tout calculé plutôt que de refaire ce calcul
  // côté navigateur (évite toute divergence de fuseau horaire).
  const nowParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const g = (t) => nowParts.find((p) => p.type === t).value;
  const nowWeekday = new Date(`${g('year')}-${g('month')}-${g('day')}T00:00:00Z`).getUTCDay();
  const nowMinutes = Number(g('hour')) * 60 + Number(g('minute'));
  const toMinutes = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const todayStr = `${g('year')}-${g('month')}-${g('day')}`;

  // Conges en cours ou a venir (dates de salon, YYYY-MM-DD) : les pages de reservation ne doivent plus proposer un
  // coiffeur en conge (le client perdait du temps a choisir quelqu'un sans aucun creneau). Pas de note : c'est public.
  const [leaveRows] = await pool.query(
    `SELECT bl.barber_id, bl.start_date, bl.end_date FROM barber_leaves bl
     JOIN barbers b ON b.id = bl.barber_id
     WHERE b.salon_id = ? AND bl.end_date >= ? ORDER BY bl.start_date`,
    [req.salon.id, todayStr]
  );

  // Jours « sans RDV » en cours ou a venir : affiches dans le calendrier, et la borne propose le coiffeur ces jours-la.
  const [walkinRows] = await pool.query(
    `SELECT w.barber_id, w.start_date, w.end_date FROM barber_walkin_days w
     JOIN barbers b ON b.id = w.barber_id
     WHERE b.salon_id = ? AND w.end_date >= ? ORDER BY w.start_date`,
    [req.salon.id, todayStr]
  );

  // Identifiants de prestations/suppléments NON réalisés par ce coiffeur —
  // pas un secret (les catalogues sont déjà publics), utile au kiosk pour
  // filtrer le formulaire une fois le coiffeur choisi.
  const items = barbers.map((b) => {
    const myBreaksToday = breaks.filter((bk) => bk.barber_id === b.id && bk.active && bk.weekday === nowWeekday);
    const onBreakNow = myBreaksToday.some((bk) => nowMinutes >= toMinutes(bk.start_time) && nowMinutes < toMinutes(bk.end_time));

    // En dehors de ses horaires de travail (pas de plage active pour
    // aujourd'hui, ou hors de la plage horaire) - le kiosk (sans-RDV)
    // ne doit jamais proposer un coiffeur qui a fini sa journée, ou
    // qui n'est pas encore arrivé. Ne s'applique QUE si des horaires
    // ont été explicitement réglés pour ce coiffeur au moins un jour
    // de la semaine - sinon (jamais configuré), on garde le
    // comportement historique "toujours disponible" pour ne pas
    // masquer silencieusement un coiffeur qu'on vient de créer.
    const myScheduleEver = schedules.filter((s) => s.barber_id === b.id);
    const myScheduleToday = myScheduleEver.filter((s) => s.active && s.weekday === nowWeekday);
    const withinHours = myScheduleToday.some((s) => nowMinutes >= toMinutes(s.start_time) && nowMinutes < toMinutes(s.end_time));
    const outsideHoursNow = myScheduleEver.length > 0 && !withinHours;

    const myLeaves = leaveRows.filter((l) => l.barber_id === b.id)
      .map((l) => ({ start_date: String(l.start_date).slice(0, 10), end_date: String(l.end_date).slice(0, 10) }));

    const myWalkin = walkinRows.filter((w) => w.barber_id === b.id)
      .map((w) => ({ start_date: String(w.start_date).slice(0, 10), end_date: String(w.end_date).slice(0, 10) }));

    return Object.assign({}, stripSecrets(b), {
      walkin_days: myWalkin,
      walkin_today: myWalkin.some((w) => w.start_date <= todayStr && todayStr <= w.end_date),
      leaves: myLeaves,
      on_leave_today: myLeaves.some((l) => l.start_date <= todayStr && todayStr <= l.end_date),
      schedules: schedules.filter((s) => s.barber_id === b.id).sort((a, c) => a.weekday - c.weekday),
      breaks: breaks.filter((bk) => bk.barber_id === b.id).sort((a, c) => a.weekday - c.weekday),
      on_break_now: onBreakNow,
      outside_hours_now: outsideHoursNow,
      disabled_service_ids: svcExcl.filter((e) => e.barber_id === b.id).map((e) => e.service_id),
      disabled_extra_ids: extExcl.filter((e) => e.barber_id === b.id).map((e) => e.extra_id),
      service_overrides: ovrMap(svcOvr, b.id, 'service_id'),
      extra_overrides: ovrMap(extOvr, b.id, 'extra_id')
    });
  });

  return { ok: true, items, on_duty: await activeBarberCount(req.salon.id) };
}
router.get('/', wrap(async (req, res) => {
  res.json(await readCache.shared(req.salon.id, 'barbers:' + (req.query.all === '1'), () => barbersList(req)));
}));

// ---------- Codes PIN : jamais un code deja utilise, ni un code qui a deja servi (coiffeur supprime / code remplace) ----------
async function pinUnavailable(salonId, pin, exceptBarberId) {
  const [[used]] = await pool.query('SELECT id FROM barbers WHERE salon_id = ? AND pin_code = ? AND id <> ? LIMIT 1', [salonId, pin, exceptBarberId || '']);
  if (used) return 'Ce code PIN est déjà utilisé par un autre coiffeur de ce salon';
  const [[retired]] = await pool.query('SELECT pin_code FROM barber_retired_pins WHERE salon_id = ? AND pin_code = ?', [salonId, pin]);
  if (retired) return 'Ce code PIN a déjà servi : par sécurité, il ne peut plus être redonné';
  return null;
}
async function generateFreePin(salonId) {
  for (let digits = 4; digits <= 6; digits++) {
    for (let i = 0; i < 60; i++) {
      const pin = String(crypto.randomInt(10 ** (digits - 1), 10 ** digits));
      if (!(await pinUnavailable(salonId, pin))) return pin;
    }
  }
  throw new Error('Impossible de générer un code PIN libre');
}
async function retirePin(salonId, pin) {
  if (pin) await pool.query('INSERT IGNORE INTO barber_retired_pins (salon_id, pin_code) VALUES (?, ?)', [salonId, pin]);
}

router.post('/', requireAdmin, wrap(async (req, res) => {
  const { name, sort_order, photo_url } = req.body;
  // pin_code 'auto' : le serveur choisit un code libre (jamais un code deja utilise ou qui a deja servi).
  let pin_code = req.body.pin_code === 'auto' ? await generateFreePin(req.salon.id) : req.body.pin_code;
  if (!name) return res.status(400).json({ error: 'Le nom est requis' });
  if (pin_code && !/^\d{4,8}$/.test(pin_code)) {
    return res.status(400).json({ error: 'Le code PIN doit contenir entre 4 et 8 chiffres' });
  }
  if (pin_code) { const why = await pinUnavailable(req.salon.id, pin_code); if (why) return res.status(409).json({ error: why }); }
  if (photo_url && !isSafePhotoUrl(photo_url)) {
    return res.status(400).json({ error: "Format d'image invalide" });
  }
  // Équipe figée dès la création : plus de "masqué en attendant qu'on
  // choisisse" - il faut savoir tout de suite si ce coiffeur rejoint
  // l'équipe Sans RDV (visible kiosk) ou RDV en ligne (visible rdv.html),
  // les deux équipes ne se recoupent jamais.
  const modeMap = {
    walkin: { accepts_appointments: 0, kiosk_hidden: 0 },
    online: { accepts_appointments: 1, kiosk_hidden: 1 }
  };
  // Plus de choix d'equipe a la creation : un coiffeur prend des RDV, et ses jours « sans RDV » se cochent dans
  // son calendrier (onglet Congés). 'walkin' reste accepte pour les anciens appels.
  const mode = req.body.mode === undefined || req.body.mode === null || req.body.mode === '' ? 'online' : req.body.mode;
  if (!modeMap[mode]) {
    return res.status(400).json({ error: "mode doit être 'walkin' ou 'online'" });
  }
  const { accepts_appointments, kiosk_hidden } = modeMap[mode];
  const id = crypto.randomUUID();
  try {
    await pool.query(
      'INSERT INTO barbers (id, salon_id, name, sort_order, pin_code, photo_url, accepts_appointments, kiosk_hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, req.salon.id, name, Number(sort_order) || 0, pin_code || null, photo_url || null, accepts_appointments, kiosk_hidden]
    );
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Ce code PIN est déjà utilisé par un autre coiffeur de ce salon' });
    }
    throw err;
  }
  const [[item]] = await pool.query('SELECT * FROM barbers WHERE id = ?', [id]);
  logActivity(req.salon.id, 'barber_create', 'Coiffeur "' + name + '" ajouté');
  res.json({ ok: true, item: stripSecrets(item), pin: req.body.pin_code === 'auto' ? pin_code : undefined });
}));

router.put('/:id', requireAdmin, wrap(async (req, res) => {
  const [[current]] = await pool.query('SELECT id, pin_code, deleted_at FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!current) return res.status(404).json({ error: 'Coiffeur introuvable' });
  if (current.deleted_at) return res.status(410).json({ error: 'Ce coiffeur a été supprimé' });
  let newPin;
  const sets = [];
  const params = [];
  if (req.body.name !== undefined) { sets.push('name = ?'); params.push(req.body.name); }
  if (req.body.active !== undefined) { sets.push('active = ?'); params.push(req.body.active ? 1 : 0); }
  if (req.body.sort_order !== undefined) { sets.push('sort_order = ?'); params.push(Number(req.body.sort_order) || 0); }
  if (req.body.pin_code !== undefined) {
    newPin = req.body.pin_code === 'auto' ? await generateFreePin(req.salon.id) : req.body.pin_code;
    if (newPin && !/^\d{4,8}$/.test(newPin)) {
      return res.status(400).json({ error: 'Le code PIN doit contenir entre 4 et 8 chiffres' });
    }
    if (newPin) { const why = await pinUnavailable(req.salon.id, newPin, req.params.id); if (why) return res.status(409).json({ error: why }); }
    sets.push('pin_code = ?'); params.push(newPin || null);
  }
  if (req.body.photo_url !== undefined) {
    if (req.body.photo_url && !isSafePhotoUrl(req.body.photo_url)) {
      return res.status(400).json({ error: "Format d'image invalide" });
    }
    sets.push('photo_url = ?'); params.push(req.body.photo_url || null);
  }
  if (req.body.timer_enabled !== undefined) { sets.push('timer_enabled = ?'); params.push(req.body.timer_enabled ? 1 : 0); }
  if (req.body.color !== undefined) {
    if (req.body.color && !/^#[0-9a-fA-F]{6}$/.test(req.body.color)) {
      return res.status(400).json({ error: 'Couleur invalide (format #RRGGBB attendu)' });
    }
    sets.push('color = ?'); params.push(req.body.color || null);
  }

  // Un seul mode possible par coiffeur, plus de "disponible partout"
  // implicite : le client envoie 'walkin' | 'online' | 'none', traduit
  // ici en les deux colonnes historiques pour ne rien casser ailleurs
  // dans le code (kiosk.html, rdv.html, appointments.js les lisent
  // toujours telles quelles).
  //   'walkin' -> accepts_appointments=0, kiosk_hidden=0 (visible kiosk seul)
  //   'online' -> accepts_appointments=1, kiosk_hidden=1 (visible RDV seul)
  //   'none'   -> accepts_appointments=0, kiosk_hidden=1 (masqué partout)
  if (req.body.mode !== undefined) {
    const mode = req.body.mode;
    const map = {
      walkin: { accepts_appointments: 0, kiosk_hidden: 0 },
      online: { accepts_appointments: 1, kiosk_hidden: 1 },
      none: { accepts_appointments: 0, kiosk_hidden: 1 }
    };
    if (!map[mode]) return res.status(400).json({ error: "mode doit être 'walkin', 'online' ou 'none'" });
    sets.push('accepts_appointments = ?'); params.push(map[mode].accepts_appointments);
    sets.push('kiosk_hidden = ?'); params.push(map[mode].kiosk_hidden);
  }
  if (!sets.length) return res.json({ ok: true });
  params.push(req.params.id, req.salon.id);

  const [[before]] = await pool.query('SELECT name FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  const label = 'Coiffeur "' + (req.body.name || (before ? before.name : req.params.id)) + '"';

  try {
    await pool.query(`UPDATE barbers SET ${sets.join(', ')} WHERE id = ? AND salon_id = ?`, params);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Ce code PIN est déjà utilisé par un autre coiffeur de ce salon' });
    }
    throw err;
  }
  if (req.body.active !== undefined) {
    logActivity(req.salon.id, req.body.active ? 'barber_restore' : 'barber_archive', label + (req.body.active ? ' réactivé' : ' archivé'));
  } else if (req.body.timer_enabled !== undefined) {
    logActivity(req.salon.id, 'barber_edit', label + ' — Timer ' + (req.body.timer_enabled ? 'activé' : 'désactivé'));
  } else {
    logActivity(req.salon.id, 'barber_edit', label + ' modifié');
  }
  // Code remplace : l'ancien ne sera plus jamais redonne.
  if (req.body.pin_code !== undefined && current.pin_code && current.pin_code !== newPin) await retirePin(req.salon.id, current.pin_code);
  res.json({ ok: true, pin: req.body.pin_code === 'auto' ? newPin : undefined });
}));

// ---------- Supprimer un coiffeur (definitif pour le salon, historique conserve) ----------
// Refuse tant qu'il a des rendez-vous a venir ou des clients dans la file (a deplacer / annuler d'abord).
// Ses ventes, passages et stats passes restent rattaches a lui (nom suivi de « (supprimé) ») : rien n'est fausse.
// Ses reglages (horaires, pauses, conges, jours sans RDV, tarifs, prestations) sont retires ; son code PIN est retire
// pour toujours (il ne peut plus se connecter et le code ne sera jamais redonne).
router.post('/:id/remove', requireAdmin, wrap(async (req, res) => {
  const [[b]] = await pool.query('SELECT id, name, pin_code, deleted_at FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!b || b.deleted_at) return res.status(404).json({ error: 'Coiffeur introuvable' });
  if (String(req.body.confirm_name || '').trim().toLowerCase() !== String(b.name).trim().toLowerCase()) {
    return res.status(400).json({ error: 'Tapez le nom exact du coiffeur pour confirmer la suppression' });
  }
  const settings = await getSettings(req.salon.id);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone || 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const part = (t) => parts.find((p) => p.type === t).value;
  const nowLocal = part('year') + '-' + part('month') + '-' + part('day') + ' ' + part('hour') + ':' + part('minute') + ':00';
  const [appointments] = await pool.query(
    `SELECT a.id, a.client_name, a.email, a.phone, DATE_FORMAT(a.scheduled_at, '%Y-%m-%d %H:%i') AS scheduled_at, ${serviceNameSql()} AS service_name
     FROM appointments a LEFT JOIN services s ON s.id = a.service_id
     WHERE a.salon_id = ? AND a.barber_id = ? AND a.scheduled_at >= ? AND a.status NOT IN ('cancelled', 'completed', 'no_show')
       AND (a.promoted_queue_id IS NULL OR a.promoted_queue_id NOT IN (SELECT id FROM queue WHERE status IN ('done','cancelled')))
     ORDER BY a.scheduled_at`,
    [req.salon.id, b.id, nowLocal]
  );
  const [queueRows] = await pool.query(
    "SELECT id, client_name, status, checkin_at FROM queue WHERE salon_id = ? AND barber_id = ? AND status IN ('waiting','in_progress') ORDER BY checkin_at",
    [req.salon.id, b.id]
  );
  if (appointments.length || queueRows.length) {
    return res.status(409).json({
      error: b.name + ' a encore ' + (appointments.length ? appointments.length + ' rendez-vous à venir' : '') + (appointments.length && queueRows.length ? ' et ' : '') +
        (queueRows.length ? queueRows.length + ' client(s) dans la file' : '') + ' : déplacez-les ou annulez-les d\'abord.',
      appointments, queue: queueRows
    });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const t of ['barber_schedules', 'barber_breaks', 'barber_leaves', 'barber_walkin_days', 'barber_service_prices', 'barber_extra_prices',
                     'barber_service_exclusions', 'barber_extra_exclusions', 'ticket_drafts']) {
      await conn.query(`DELETE FROM ${t} WHERE barber_id = ?`, [b.id]);
    }
    if (b.pin_code) await conn.query('INSERT IGNORE INTO barber_retired_pins (salon_id, pin_code) VALUES (?, ?)', [req.salon.id, b.pin_code]);
    await conn.query(
      "UPDATE barbers SET active = 0, deleted_at = NOW(), pin_code = NULL, accepts_appointments = 0, kiosk_hidden = 1, name = ? WHERE id = ?",
      [String(b.name).slice(0, 80) + ' (supprimé)', b.id]
    );
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  logActivity(req.salon.id, 'barber_delete', 'Coiffeur "' + b.name + '" supprimé (historique conservé)');
  res.json({ ok: true, deleted: true });
}));

router.delete('/:id', requireAdmin, wrap(async (req, res) => {
  const [[before]] = await pool.query('SELECT name FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  await pool.query('UPDATE barbers SET active = 0 WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  logActivity(req.salon.id, 'barber_archive', 'Coiffeur "' + (before ? before.name : req.params.id) + '" archivé');
  res.json({ ok: true, archived: true });
}));

/**
 * Connexion d'un coiffeur par code PIN (pour "Mon poste" sur son téléphone).
 * Ne nécessite pas le mot de passe admin : posséder le bon PIN pour CE
 * salon suffit.
 */
router.post('/login', loginRateLimiter('barber-pin-login'), wrap(async (req, res) => {
  const pin = String(req.body.pin || '').trim();
  if (!pin) return res.status(400).json({ error: 'Code PIN requis' });

  const [[barber]] = await pool.query(
    'SELECT id, name, accepts_appointments, timer_enabled FROM barbers WHERE salon_id = ? AND pin_code = ? AND active = 1 LIMIT 1',
    [req.salon.id, pin]
  );
  if (!barber) return res.status(401).json({ error: 'Code PIN incorrect' });

  var sourceLabel = req.body.source === 'poste' ? 'au Poste' : req.body.source === 'caisse' ? 'à la Caisse' : req.body.source === 'cloture' ? 'pour vérification (Clôture)' : '';
  logActivity(req.salon.id, 'barber_login', 'Connexion' + (sourceLabel ? ' ' + sourceLabel : '') + ' de "' + barber.name + '" (code PIN)');

  // Recomptage du fond de caisse en attente (uniquement la clôture la plus
  // récente, règle partagée avec /api/owner/caisse/pending-recount).
  const pendingRecount = req.body.source === 'caisse' ? await getPendingRecount(req.salon.id) : null;

  res.json({ ok: true, barber, pending_recount: pendingRecount });
}));

/**
 * Remplace tous les horaires d'un coiffeur d'un coup.
 * Corps attendu : { schedules: [{ weekday, start_time, end_time, active, extra_from?, extra_to?, extra_off? }, ...] }
 * extra_from / extra_to : plage des RDV extra de ce coiffeur ce jour-là ; extra_off : pas d'extra ce jour-là.
 */
router.put('/:id/schedule', requireAdmin, wrap(async (req, res) => {
  const [[owned]] = await pool.query(
    'SELECT id FROM barbers WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });

  const list = Array.isArray(req.body.schedules) ? req.body.schedules : [];
  const days = list.map(s => Number(s.weekday));
  if (list.length !== 7 || new Set(days).size !== 7 || days.some(d => !Number.isInteger(d) || d < 0 || d > 6) ||
      list.some(s => !/^\d{2}:\d{2}$/.test(s.start_time || '') || !/^\d{2}:\d{2}$/.test(s.end_time || '') || s.start_time >= s.end_time || typeof s.active !== 'boolean')) {
    return res.status(400).json({ error: 'Planning incomplet ou invalide : aucun horaire modifié' });
  }

  const validHour = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  const breakListToCheck = Array.isArray(req.body.breaks) ? req.body.breaks : [];
  if (list.some(x => !validHour(x.start_time) || !validHour(x.end_time)) ||
      breakListToCheck.some(x => !Number.isInteger(Number(x.weekday)) || Number(x.weekday) < 0 || Number(x.weekday) > 6 ||
        !validHour(x.start_time) || !validHour(x.end_time) || x.start_time >= x.end_time)) {
    return res.status(400).json({ error: 'Horaires ou pauses invalides : aucune modification' });
  }
  // RDV extra du jour : rien (plage du salon), une plage « de … à … » (de 6:00 à minuit au plus), ou « pas d'extra ».
  const validExtra = (v) => v === '24:00' || validHour(v);
  for (const x of list) {
    const has = x.extra_from || x.extra_to;
    if (x.extra_off && has) return res.status(400).json({ error: "RDV extra : choisissez une plage OU « Pas d'extra », pas les deux." });
    if (has && (!validExtra(x.extra_from) || !validExtra(x.extra_to) || x.extra_from >= x.extra_to || x.extra_from < '06:00')) {
      return res.status(400).json({ error: 'Plage des RDV extra invalide (de 6:00 à minuit, début avant la fin) : aucune modification' });
    }
  }
  let rows = [], breakRows = [];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
  await conn.query('DELETE FROM barber_schedules WHERE barber_id = ?', [req.params.id]);

  // On garde une ligne par jour même désactivé (active=0), pas seulement
  // les jours actifs : ça permet de distinguer "jamais configuré du
  // tout" (aucune ligne en base - comportement par défaut : toujours
  // disponible) de "explicitement décoché sur tous les jours" (des
  // lignes existent, toutes inactives - ce coiffeur ne doit alors plus
  // être proposable pour un RDV, cf. la liste "Ajouter un RDV").
  rows = list
    .filter((s) => s.start_time && s.end_time)
    .map((s) => [crypto.randomUUID(), req.params.id, Number(s.weekday), s.start_time, s.end_time, s.active ? 1 : 0,
      s.extra_off ? null : (s.extra_from || null), s.extra_off ? null : (s.extra_to === '24:00' ? '23:59:59' : (s.extra_to || null)), s.extra_off ? 1 : 0]);

  if (rows.length) {
    await conn.query(
      'INSERT INTO barber_schedules (id, barber_id, weekday, start_time, end_time, active, extra_from, extra_to, extra_off) VALUES ?',
      [rows]
    );
  }

  // Pauses (ex: déjeuner) — même principe que les horaires : on
  // remplace tout à chaque sauvegarde, plusieurs pauses possibles par
  // jour (weekday peut se répéter dans la liste).
  const breakList = Array.isArray(req.body.breaks) ? req.body.breaks : [];
  await conn.query('DELETE FROM barber_breaks WHERE barber_id = ?', [req.params.id]);
  breakRows = breakList
    .filter((b) => b.start_time && b.end_time)
    .map((b) => [crypto.randomUUID(), req.params.id, Number(b.weekday), b.start_time, b.end_time, 1]);
  if (breakRows.length) {
    await conn.query(
      'INSERT INTO barber_breaks (id, barber_id, weekday, start_time, end_time, active) VALUES ?',
      [breakRows]
    );
  }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  res.json({ ok: true, saved: rows.length, breaks_saved: breakRows.length });
}));

/**
 * Tableau de bord, filtre de période GLOBAL (Jour / Semaine / Mois / Plage, comme la fiche coiffeur) :
 * courbe de l'encaissé du salon + période précédente, et manque à gagner global (somme des coiffeurs actifs).
 * ?start&end (ISO UTC, fin exclue) & start_date&end_date (jours locaux inclus).
 */
router.get('/salon-stats', requireAdmin, wrap(async (req, res) => {
  const { start, end, start_date, end_date } = req.query;
  if (!start || !end || isNaN(new Date(start)) || isNaN(new Date(end)) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(start_date || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end_date || '') || start_date > end_date || daysBetween(start_date, end_date) > 400) {
    return res.status(400).json({ error: 'Période invalide' });
  }
  const settings = await getSettings(req.salon.id);
  const series = await barberSeries(req.salon.id, null, start_date, end_date, settings.timezone);
  const sum = (a) => a.reduce((x, y) => x + (y || 0), 0);
  const [active] = await pool.query('SELECT id, name FROM barbers WHERE salon_id = ? AND active = 1 ORDER BY name', [req.salon.id]);
  const startSql = toSqlUtc(new Date(start)), endSql = toSqlUtc(new Date(end));
  let potential = 0, freeSlots = 0, available = 0, booked = 0, catalogBased = false, freeCents = 0, missedCents = 0, missedCount = 0;
  const perBarber = [];
  const missedBreakdown = { absent: { count: 0, cents: 0 }, client: { count: 0, cents: 0 }, salon: { count: 0, cents: 0 }, unknown: { count: 0, cents: 0 } };
  for (const b of active) {
    const c = await barberPeriodCore(req.salon.id, b.id, startSql, endSql, start_date, end_date);
    const a = c.availability;
    if (!a || !a.available_minutes) continue;
    potential += a.potential_revenue_cents; freeSlots += a.free_slots; available += a.available_minutes; booked += c.booked_minutes;
    freeCents += a.free_revenue_cents; missedCents += a.missed_revenue_cents; missedCount += a.missed_appointments;
    Object.keys(missedBreakdown).forEach((k) => { const v = (a.missed_breakdown || {})[k]; if (v) { missedBreakdown[k].count += v.count; missedBreakdown[k].cents += v.cents; } });
    if (a.potential_basis === 'catalog') catalogBased = true;
    perBarber.push({ id: b.id, name: b.name, potential_revenue_cents: a.potential_revenue_cents, occupancy_pct: a.occupancy_pct });
  }
  perBarber.sort((x, y) => y.potential_revenue_cents - x.potential_revenue_cents);

  // CA général de la période : détail prestations / suppléments / produits, tickets, panier moyen.
  const [[ca]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN si.item_type = 'service' THEN si.unit_price_cents * si.quantity ELSE 0 END), 0) AS services,
            COALESCE(SUM(CASE WHEN si.item_type = 'extra' THEN si.unit_price_cents * si.quantity ELSE 0 END), 0) AS extras,
            COALESCE(SUM(CASE WHEN si.item_type = 'product' THEN si.unit_price_cents * si.quantity ELSE 0 END), 0) AS products,
            COALESCE(SUM(si.unit_price_cents * si.quantity), 0) AS lines_total,
            COUNT(DISTINCT si.sale_id) AS tickets
     FROM sale_items si JOIN sales s ON s.id = si.sale_id
     WHERE s.salon_id = ? AND s.created_at >= ? AND s.created_at < ?`,
    [req.salon.id, startSql, endSql]
  );
  const [[cash]] = await pool.query(
    'SELECT COALESCE(SUM(total_price_cents), 0) AS total, COUNT(*) AS n FROM sales WHERE salon_id = ? AND created_at >= ? AND created_at < ?',
    [req.salon.id, startSql, endSql]
  );
  const span = new Date(end).getTime() - new Date(start).getTime();
  const [[cashPrev]] = await pool.query(
    'SELECT COALESCE(SUM(total_price_cents), 0) AS total FROM sales WHERE salon_id = ? AND created_at >= ? AND created_at < ?',
    [req.salon.id, toSqlUtc(new Date(new Date(start).getTime() - span)), startSql]
  );

  // Classement des coiffeurs sur la période : encaissé (prestations + produits), rapidité (durée réelle moyenne), produits.
  const soldMap = await salesRevenueByBarber(pool, req.salon.id, { fromSql: startSql, toSql: endSql });
  const [doneRows] = await pool.query(
    `SELECT barber_id, COUNT(*) AS n FROM queue WHERE salon_id = ? AND status = 'done' AND NOT (auto_unstarted = 1 AND paid_at IS NULL AND prepaid_at IS NULL) AND end_at >= ? AND end_at < ? GROUP BY barber_id`,
    [req.salon.id, startSql, endSql]
  );
  const doneBy = Object.fromEntries(doneRows.map((x) => [x.barber_id, Number(x.n)]));
  const [allBarbers] = await pool.query('SELECT id, name, photo_url FROM barbers WHERE salon_id = ?', [req.salon.id]);
  const byRevenue = allBarbers.map((b) => {
    const sold = soldMap.get(b.id);
    return { id: b.id, name: b.name, photo_url: b.photo_url, revenue_cents: sold ? sold.service_cents + sold.product_cents : 0, done_count: doneBy[b.id] || 0 };
  }).filter((x) => x.revenue_cents > 0 || x.done_count > 0).sort((x, y) => y.revenue_cents - x.revenue_cents).slice(0, 5);
  const [bySpeed] = await pool.query(
    `SELECT b.id, b.name, b.photo_url, ROUND(AVG(TIMESTAMPDIFF(MINUTE, q.start_at, q.end_at))) AS avg_minutes, COUNT(*) AS done_count
     FROM queue q JOIN barbers b ON b.id = q.barber_id
     WHERE q.salon_id = ? AND q.status = 'done' AND NOT (q.auto_unstarted = 1 AND q.paid_at IS NULL AND q.prepaid_at IS NULL) AND q.end_at >= ? AND q.end_at < ? AND q.start_at IS NOT NULL
     GROUP BY b.id ORDER BY avg_minutes ASC LIMIT 5`,
    [req.salon.id, startSql, endSql]
  );
  const [byProducts] = await pool.query(
    `SELECT b.id, b.name, b.photo_url, COALESCE(SUM(si.unit_price_cents * si.quantity), 0) AS product_revenue_cents, COALESCE(SUM(si.quantity), 0) AS product_count
     FROM sale_items si JOIN sales s ON s.id = si.sale_id JOIN barbers b ON b.id = COALESCE(si.barber_id, s.barber_id)
     WHERE s.salon_id = ? AND si.item_type = 'product' AND s.created_at >= ? AND s.created_at < ?
     GROUP BY b.id ORDER BY product_revenue_cents DESC LIMIT 5`,
    [req.salon.id, startSql, endSql]
  );

  res.json({
    revenue: {
      total_cents: Number(cash.total), previous_total_cents: Number(cashPrev.total), tickets: Number(cash.n),
      avg_ticket_cents: Number(cash.n) ? Math.round(Number(cash.total) / Number(cash.n)) : null,
      services_cents: Number(ca.services), extras_cents: Number(ca.extras), products_cents: Number(ca.products)
    },
    leaderboard: {
      by_revenue: byRevenue,
      by_speed: bySpeed.map((x) => ({ id: x.id, name: x.name, photo_url: x.photo_url, avg_minutes: Number(x.avg_minutes), done_count: Number(x.done_count) })),
      by_products: byProducts.map((x) => ({ id: x.id, name: x.name, photo_url: x.photo_url, product_revenue_cents: Number(x.product_revenue_cents), product_count: Number(x.product_count) }))
    },
    ok: true, series,
    total_cents: sum(series.barber_cents), previous_total_cents: sum(series.previous_cents),
    potential_revenue_cents: potential, free_slots: freeSlots,
    free_revenue_cents: freeCents, missed_revenue_cents: missedCents, missed_appointments: missedCount, missed_breakdown: missedBreakdown,
    occupancy_pct: available > 0 ? Math.round((100 * booked) / available) : 0,
    potential_catalog_based: catalogBased,
    per_barber: perBarber
  });
}));

/**
 * Courbe GLOBALE du salon (tableau de bord) : encaissé (prestations + produits) par jour / semaine / mois,
 * et la même courbe sur la période précédente. ?start_date=AAAA-MM-JJ&end_date=AAAA-MM-JJ (jours locaux inclus).
 */
router.get('/salon-series', requireAdmin, wrap(async (req, res) => {
  const { start_date, end_date } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start_date || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end_date || '') || start_date > end_date || daysBetween(start_date, end_date) > 400) {
    return res.status(400).json({ error: 'Période invalide' });
  }
  const settings = await getSettings(req.salon.id);
  const series = await barberSeries(req.salon.id, null, start_date, end_date, settings.timezone);
  const sum = (a) => a.reduce((x, y) => x + (y || 0), 0);
  res.json({ ok: true, series, total_cents: sum(series.barber_cents), previous_total_cents: sum(series.previous_cents) });
}));

/**
 * Statistiques d'un coiffeur sur une période donnée. Le client calcule
 * lui-même les bornes (start/end en ISO UTC) à partir de son fuseau
 * local — le serveur se contente de filtrer, évitant tout décalage
 * jour/heure entre le fuseau du serveur et celui du salon.
 */
const toSqlUtc = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
function addDaysStr(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) { return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000); }

/**
 * Chiffres d'un coiffeur sur UNE période (utilisé pour la période affichée ET la période précédente, pour les
 * comparaisons « +12 % »). startSql/endSql : bornes UTC ; start_date/end_date : jours locaux du salon (inclus).
 */
async function barberPeriodCore(salonId, barberId, startSql, endSql, start_date, end_date) {
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS done_count, COALESCE(SUM(total_price_cents), 0) AS revenue_cents,
            COALESCE(SUM(TIMESTAMPDIFF(MINUTE, start_at, end_at)), 0) AS booked_minutes
     FROM queue q
     WHERE barber_id = ? AND salon_id = ? AND status = 'done' AND NOT (auto_unstarted = 1 AND paid_at IS NULL AND prepaid_at IS NULL)
     AND end_at >= ? AND end_at < ?`,
    [barberId, salonId, startSql, endSql]
  );

  // Chiffre d'affaires ENCAISSÉ à son nom (prestations, suppléments ET produits), ligne par ligne, depuis les
  // ventes de la caisse - voir salesRevenueByBarber. Les passages terminés (nombre, minutes) restent ceux de la file.
  const sold = (await salesRevenueByBarber(pool, salonId, { fromSql: startSql, toSql: endSql })).get(barberId)
    || { service_cents: 0, service_count: 0, product_cents: 0, product_count: 0 };

  // Nombre de passages : lignes de ticket attribuees a ce coiffeur par un AUTRE coiffeur (ou retirees de ses passages) - voir lineAttribution.js.
  const adj = applyTransfers(
    new Map([[barberId, { name: null, count: Number(row.done_count), cents: Number(row.revenue_cents) }]]),
    await serviceLineTransfers(pool, salonId, { fromSql: startSql, toSql: endSql })
  ).get(barberId);
  const doneCount = Math.max(0, adj.count);
  const revenueCents = sold.service_cents;
  const bookedMinutes = Number(row.booked_minutes);
  const productCount = sold.product_count;
  const productRevenueCents = sold.product_cents;
  const totalCents = revenueCents + productRevenueCents;

  // Tickets encaissés à son nom (une vente = un client) : base du panier moyen et des ventes en plus, cohérente
  // avec « encaissé » (même source : les ventes de la caisse).
  const [[tk]] = await pool.query(
    `SELECT COUNT(*) AS tickets, COALESCE(SUM(has_addon), 0) AS with_addon FROM (
       SELECT si.sale_id, MAX(si.item_type IN ('extra', 'product')) AS has_addon
       FROM sale_items si JOIN sales s ON s.id = si.sale_id
       WHERE s.salon_id = ? AND s.created_at >= ? AND s.created_at < ? AND COALESCE(si.barber_id, s.barber_id) = ?
       GROUP BY si.sale_id) t`,
    [salonId, startSql, endSql, barberId]
  );
  const tickets = Number(tk.tickets);

  const core = {
    done_count: doneCount,
    revenue_cents: totalCents,
    service_revenue_cents: revenueCents,
    product_count: productCount,
    product_revenue_cents: productRevenueCents,
    booked_minutes: bookedMinutes,
    tickets_count: tickets,
    // Panier moyen : ce que rapporte un client (un ticket encaissé) en moyenne, prestations + produits.
    avg_ticket_cents: tickets > 0 ? Math.round(totalCents / tickets) : null,
    // Ventes en plus : part de ses tickets avec au moins un supplément ou un produit.
    addon_rate_pct: tickets > 0 ? Math.round((100 * Number(tk.with_addon)) / tickets) : null
  };

  if (!(start_date && end_date)) return core;

  // RDV ratés sur ses RDV de la période : annulés, et absents (RDV arrivé en file puis marqué absent).
  const [[missed]] = await pool.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(a.status = 'cancelled'), 0) AS cancelled,
            COALESCE(SUM(a.status <> 'cancelled' AND q.status = 'cancelled'), 0) AS no_show
     FROM appointments a LEFT JOIN queue q ON q.id = a.promoted_queue_id
     WHERE a.salon_id = ? AND a.barber_id = ? AND a.scheduled_at >= ? AND a.scheduled_at <= ?`,
    [salonId, barberId, start_date + ' 00:00:00', end_date + ' 23:59:59']
  );
  core.appointments_total = Number(missed.total);
  core.cancelled_count = Number(missed.cancelled);
  core.no_show_count = Number(missed.no_show);

  // Calcul des créneaux disponibles/libres : nécessite les dates
  // locales de salon en jours calendaires précis (start_date/end_date,
  // YYYY-MM-DD inclus) - jamais dérivées de start/end (UTC), qui
  // décaleraient le jour selon l'heure d'été/hiver (même piège que
  // scheduled_at ailleurs dans l'app).
  const [schedules] = await pool.query('SELECT weekday, start_time, end_time FROM barber_schedules WHERE barber_id = ? AND active = 1', [barberId]);
  const [breaks] = await pool.query('SELECT weekday, start_time, end_time FROM barber_breaks WHERE barber_id = ? AND active = 1', [barberId]);
  const [leaves] = await pool.query('SELECT start_date, end_date FROM barber_leaves WHERE barber_id = ?', [barberId]);
  const settings = await getSettings(salonId);
  const slotStepMin = Number(settings.rdv_slot_step_min) || 15;

  const schedByDay = {};
  schedules.forEach((x) => { schedByDay[x.weekday] = x; });
  const breaksByDay = {};
  breaks.forEach((x) => { (breaksByDay[x.weekday] = breaksByDay[x.weekday] || []).push(x); });
  const leaveRanges = leaves.map((l) => ({ start: String(l.start_date).slice(0, 10), end: String(l.end_date).slice(0, 10) }));
  function timeToMin(t) { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; }
  function isOnLeave(dateStr) { return leaveRanges.some((l) => dateStr >= l.start && dateStr <= l.end); }

  let availableMinutes = 0;
  const d = new Date(start_date + 'T00:00:00Z');
  const endD = new Date(end_date + 'T00:00:00Z');
  while (d <= endD) {
    const dateStr = d.toISOString().slice(0, 10);
    const sched = schedByDay[d.getUTCDay()]; // 0=dimanche ... 6=samedi
    if (!isOnLeave(dateStr) && sched) {
      let dayMinutes = timeToMin(sched.end_time) - timeToMin(sched.start_time);
      (breaksByDay[d.getUTCDay()] || []).forEach((x) => { dayMinutes -= Math.max(0, timeToMin(x.end_time) - timeToMin(x.start_time)); });
      availableMinutes += Math.max(0, dayMinutes);
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }

  const occupancyPct = availableMinutes > 0 ? Math.round((100 * bookedMinutes) / availableMinutes) : 0;
  // ---- Manque à gagner = créneaux libres DÉJÀ PASSÉS + RDV annulés / absents ----
  // Créneaux libres : heures de travail prévues ÉCOULÉES (rien après maintenant ; ni congés, ni fermetures du salon,
  // ni pauses) moins le temps occupé, compté avec la durée PRÉVUE des prestations réalisées (pas le chrono, qui peut
  // être arrêté trop tôt) et moins le temps des RDV ratés (comptés à part, à leur vrai prix, jamais deux fois).
  // Valorisés par ce qui aurait vraiment pu entrer dans chaque trou (voir plus bas et lib/freeGapValue).
  const tz = settings.timezone || 'Europe/Paris';
  const np = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const gp = (t) => np.find((x) => x.type === t).value;
  const nowDate = `${gp('year')}-${gp('month')}-${gp('day')}`;
  const nowMin = Number(gp('hour')) * 60 + Number(gp('minute'));
  const nowLocal = `${nowDate} ${gp('hour')}:${gp('minute')}:00`;
  const [closures] = await pool.query(
    'SELECT start_date, end_date FROM salon_closures WHERE salon_id = ? AND end_date >= ? AND start_date <= ?', [salonId, start_date, end_date]);
  const closureRanges = closures.map((c) => ({ start: String(c.start_date).slice(0, 10), end: String(c.end_date).slice(0, 10) }));
  let elapsedMinutes = 0;
  for (const day = new Date(start_date + 'T00:00:00Z'); day <= endD; day.setUTCDate(day.getUTCDate() + 1)) {
    const dateStr = day.toISOString().slice(0, 10);
    if (dateStr > nowDate) break;
    const sched = schedByDay[day.getUTCDay()];
    if (!sched || isOnLeave(dateStr) || closureRanges.some((c) => dateStr >= c.start && dateStr <= c.end)) continue;
    const ds = timeToMin(sched.start_time);
    const de = dateStr === nowDate ? Math.min(timeToMin(sched.end_time), nowMin) : timeToMin(sched.end_time);
    if (de <= ds) continue;
    let m = de - ds;
    (breaksByDay[day.getUTCDay()] || []).forEach((x) => { m -= Math.max(0, Math.min(de, timeToMin(x.end_time)) - Math.max(ds, timeToMin(x.start_time))); });
    elapsedMinutes += Math.max(0, m);
  }
  const [[occ]] = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(NULLIF(total_duration_min, 0), TIMESTAMPDIFF(MINUTE, start_at, end_at), 0)), 0) AS m
     FROM queue WHERE barber_id = ? AND salon_id = ? AND (status = 'in_progress' OR (status = 'done' AND NOT (auto_unstarted = 1 AND paid_at IS NULL AND prepaid_at IS NULL))) AND start_at >= ? AND start_at < ?`,
    [barberId, salonId, startSql, endSql]
  );
  const occupiedMinutes = Number(occ.m);
  // RDV ratés dont l'heure est passée : annulés, ou absents (arrivés en file puis marqués absents). Prix et durée
  // réservés : prestation + suppléments, au tarif du coiffeur.
  const [lost] = await pool.query(
    `SELECT COALESCE(bsp.price_cents, s.price_cents) AS svc_price, COALESCE(bsp.duration_min, s.duration_min) AS svc_dur,
            (SELECT COALESCE(SUM(COALESCE(bep.price_cents, e.price_cents)), 0) FROM appointment_extras ae JOIN extras e ON e.id = ae.extra_id
               LEFT JOIN barber_extra_prices bep ON bep.extra_id = e.id AND bep.barber_id = a.barber_id WHERE ae.appointment_id = a.id) AS ext_price,
            (SELECT COALESCE(SUM(COALESCE(bep.duration_min, e.duration_min)), 0) FROM appointment_extras ae JOIN extras e ON e.id = ae.extra_id
               LEFT JOIN barber_extra_prices bep ON bep.extra_id = e.id AND bep.barber_id = a.barber_id WHERE ae.appointment_id = a.id) AS ext_dur,
            a.status AS appt_status, a.cancelled_by, a.scheduled_at
     FROM appointments a JOIN services s ON s.id = a.service_id
     LEFT JOIN barber_service_prices bsp ON bsp.service_id = s.id AND bsp.barber_id = a.barber_id
     LEFT JOIN queue q ON q.id = a.promoted_queue_id
     WHERE a.salon_id = ? AND a.barber_id = ? AND a.scheduled_at >= ? AND a.scheduled_at <= ? AND a.scheduled_at <= ?
       AND (a.status = 'cancelled' OR q.status = 'cancelled')`,
    [salonId, barberId, start_date + ' 00:00:00', end_date + ' 23:59:59', nowLocal]
  );
  const missedCents = lost.reduce((t, x) => t + Number(x.svc_price || 0) + Number(x.ext_price || 0), 0);
  // Détail des RDV ratés : absent (pas venu, sans prévenir ni annuler), annulé par le client, annulé par le salon,
  // ou annulé avant le suivi de l'origine (« inconnue » : disparaît avec le temps).
  const missedBreakdown = { absent: { count: 0, cents: 0 }, client: { count: 0, cents: 0 }, salon: { count: 0, cents: 0 }, unknown: { count: 0, cents: 0 } };
  lost.forEach((x) => {
    const k = x.appt_status !== 'cancelled' ? 'absent' : (x.cancelled_by === 'client' || x.cancelled_by === 'salon' ? x.cancelled_by : 'unknown');
    missedBreakdown[k].count += 1;
    missedBreakdown[k].cents += Number(x.svc_price || 0) + Number(x.ext_price || 0);
  });
  const missedMinutes = lost.reduce((t, x) => t + Number(x.svc_dur || 0) + Number(x.ext_dur || 0), 0);
  // ---- Créneaux libres : les VRAIS trous de la journée, valorisés par ce qui aurait pu y entrer ----
  // Chaque trou (entre deux clients, ou contre le début / la fin de journée ou une pause), sur le temps déjà passé,
  // est rempli avec la meilleure combinaison des prestations ET des suppléments seuls du coiffeur (ses prix, ses
  // durées) ; le « déplacement magique » (un RDV avancé / reculé de 5 min) peut faire passer 5 min d'un trou à
  // l'autre. Les RDV ratés bloquent leur plage (comptés à part, à leur vrai prix, jamais deux fois). Voir lib/freeGapValue.
  const [svc] = await pool.query(
    `SELECT COALESCE(p.price_cents, s.price_cents) AS price_cents, COALESCE(p.duration_min, s.duration_min) AS duration_min
     FROM services s
     LEFT JOIN barber_service_prices p ON p.service_id = s.id AND p.barber_id = ?
     WHERE s.salon_id = ? AND s.active = 1 AND s.deleted_at IS NULL AND s.system_kind IS NULL
       AND s.id NOT IN (SELECT service_id FROM barber_service_exclusions WHERE barber_id = ?)`,
    [barberId, salonId, barberId]
  );
  const [ext] = await pool.query(
    `SELECT COALESCE(p.price_cents, e.price_cents) AS price_cents, COALESCE(p.duration_min, e.duration_min) AS duration_min
     FROM extras e
     LEFT JOIN barber_extra_prices p ON p.extra_id = e.id AND p.barber_id = ?
     WHERE e.salon_id = ? AND e.active = 1 AND e.deleted_at IS NULL
       AND e.id NOT IN (SELECT extra_id FROM barber_extra_exclusions WHERE barber_id = ?)`,
    [barberId, salonId, barberId]
  );
  const sellable = svc.map((x) => ({ kind: 'service', price_cents: Number(x.price_cents) || 0, duration_min: Number(x.duration_min) || 0 }))
    .concat(ext.map((x) => ({ kind: 'extra', price_cents: Number(x.price_cents) || 0, duration_min: Number(x.duration_min) || 0 })));
  const rates = svc.filter((x) => Number(x.duration_min) > 0 && Number(x.price_cents) > 0).map((x) => Number(x.price_cents) / Number(x.duration_min));
  const fillTable = bestFillTable(sellable, 16 * 60);

  // Heure locale du salon d'un instant UTC (queue.start_at) : { date, min }.
  const localFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const toLocal = (utc) => {
    const ps = localFmt.formatToParts(new Date(String(utc).replace(' ', 'T') + (String(utc).endsWith('Z') ? '' : 'Z')));
    const g = (t) => ps.find((x) => x.type === t).value;
    return { date: g('year') + '-' + g('month') + '-' + g('day'), min: Number(g('hour')) * 60 + Number(g('minute')) };
  };
  const busyByDay = {};
  const addBusy = (date, start, dur, nudgeable) => { if (dur > 0) (busyByDay[date] = busyByDay[date] || []).push({ start, end: start + dur, nudgeable }); };
  // Clients pris en charge : heure réelle de début, durée PRÉVUE (comme pour le temps occupé).
  const [served] = await pool.query(
    `SELECT start_at, is_appointment, COALESCE(NULLIF(total_duration_min, 0), TIMESTAMPDIFF(MINUTE, start_at, end_at), 0) AS dur
     FROM queue WHERE barber_id = ? AND salon_id = ? AND start_at IS NOT NULL
       AND (status = 'in_progress' OR (status = 'done' AND NOT (auto_unstarted = 1 AND paid_at IS NULL AND prepaid_at IS NULL)))
       AND start_at >= ? AND start_at < ?`, [barberId, salonId, startSql, endSql]);
  served.forEach((q) => { const l = toLocal(q.start_at); addBusy(l.date, l.min, Number(q.dur), Boolean(q.is_appointment)); });
  // RDV ratés (plage bloquée, valeur comptée à part) et RDV dont l'heure est passée mais pas encore commencés.
  lost.forEach((x) => { const hm = String(x.scheduled_at).slice(11, 16); addBusy(String(x.scheduled_at).slice(0, 10), timeToMin(hm), Number(x.svc_dur || 0) + Number(x.ext_dur || 0), false); });
  const [pending] = await pool.query(
    `SELECT a.scheduled_at, COALESCE(bsp.duration_min, s.duration_min) AS svc_dur,
            (SELECT COALESCE(SUM(COALESCE(bep.duration_min, e.duration_min)), 0) FROM appointment_extras ae JOIN extras e ON e.id = ae.extra_id
               LEFT JOIN barber_extra_prices bep ON bep.extra_id = e.id AND bep.barber_id = a.barber_id WHERE ae.appointment_id = a.id) AS ext_dur
     FROM appointments a JOIN services s ON s.id = a.service_id
     LEFT JOIN barber_service_prices bsp ON bsp.service_id = s.id AND bsp.barber_id = a.barber_id
     LEFT JOIN queue q ON q.id = a.promoted_queue_id
     WHERE a.salon_id = ? AND a.barber_id = ? AND a.status = 'confirmed' AND a.scheduled_at >= ? AND a.scheduled_at <= ?
       AND (q.id IS NULL OR q.status = 'waiting')`,
    [salonId, barberId, start_date + ' 00:00:00', nowLocal]);
  pending.forEach((x) => { const hm = String(x.scheduled_at).slice(11, 16); addBusy(String(x.scheduled_at).slice(0, 10), timeToMin(hm), Number(x.svc_dur || 0) + Number(x.ext_dur || 0), true); });

  let freeMinutes = 0, freeCents = 0;
  for (const day = new Date(start_date + 'T00:00:00Z'); day <= endD; day.setUTCDate(day.getUTCDate() + 1)) {
    const dateStr = day.toISOString().slice(0, 10);
    if (dateStr > nowDate) break;
    const sched = schedByDay[day.getUTCDay()];
    if (!sched || isOnLeave(dateStr) || closureRanges.some((c) => dateStr >= c.start && dateStr <= c.end)) continue;
    const ds = timeToMin(sched.start_time);
    const de = dateStr === nowDate ? Math.min(timeToMin(sched.end_time), nowMin) : timeToMin(sched.end_time);
    if (de <= ds) continue;
    // Plages de travail du jour, coupées par les pauses.
    let windows = [[ds, de]];
    (breaksByDay[day.getUTCDay()] || []).forEach((x) => {
      const bs = timeToMin(x.start_time), be = timeToMin(x.end_time);
      windows = [].concat(...windows.map(([a, b]) => (be <= a || bs >= b ? [[a, b]] : [[a, Math.min(b, bs)], [Math.max(a, be), b]].filter(([p, q]) => q > p))));
    });
    const v = dayFreeValue(windows, busyByDay[dateStr] || [], fillTable);
    freeMinutes += v.minutes; freeCents += v.cents;
  }

  core.availability = {
    available_minutes: availableMinutes,
    occupancy_pct: occupancyPct,
    elapsed_minutes: elapsedMinutes,
    occupied_minutes: occupiedMinutes,
    free_minutes: freeMinutes,
    free_slots: Math.floor(freeMinutes / slotStepMin),
    free_revenue_cents: freeCents,          // créneaux libres déjà passés, au prix moyen de ses prestations
    missed_revenue_cents: missedCents,      // RDV annulés / absents, à leur prix réservé
    missed_appointments: lost.length,
    missed_breakdown: missedBreakdown,      // { absent, client, salon, unknown } : { count, cents }
    potential_revenue_cents: freeCents + missedCents,
    potential_basis: rates.length || sellable.some((x) => x.duration_min > 0 && x.price_cents > 0) ? 'catalog' : 'none'
  };
  // Productivité : encaissé (prestations + produits) par heure de travail PRÉVUE - compare justement temps plein et mi-temps.
  core.revenue_per_hour_cents = availableMinutes > 0 ? Math.round((totalCents * 60) / availableMinutes) : null;
  return core;
}

/**
 * Courbe : encaissé (prestations + produits) du coiffeur par jour (≤ 31 jours), par semaine (≤ ~6 mois) ou par mois,
 * la moyenne des AUTRES coiffeurs actifs du salon, et la même courbe sur la période précédente (même durée, juste avant).
 */
async function barberSeries(salonId, barberId, start_date, end_date, tz) {
  const nDays = daysBetween(start_date, end_date) + 1;
  const unit = nDays === 1 ? 'hour' : nDays <= 31 ? 'day' : nDays <= 190 ? 'week' : 'month';
  const buckets = [];
  if (unit === 'hour') {
    // Une seule journée : heure par heure (8 h - 20 h au minimum, élargi aux heures où il y a eu des ventes).
    for (let h = 0; h < 24; h++) buckets.push({ from: start_date, to: start_date, hour: h });
  } else if (unit === 'day') {
    for (let i = 0; i < nDays; i++) { const ds = addDaysStr(start_date, i); buckets.push({ from: ds, to: ds }); }
  } else if (unit === 'week') {
    for (let ds = start_date; ds <= end_date; ds = addDaysStr(ds, 7)) { const te = addDaysStr(ds, 6); buckets.push({ from: ds, to: te < end_date ? te : end_date }); }
  } else {
    let ds = start_date;
    while (ds <= end_date) {
      const d = new Date(ds + 'T00:00:00Z');
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
      buckets.push({ from: ds, to: last < end_date ? last : end_date });
      ds = addDaysStr(last, 1);
    }
  }
  const utc = (ds) => parisLocalToUtcDate(ds, '00:00:00', tz);
  const prevStart = addDaysStr(start_date, -nDays);
  const winFrom = utc(prevStart), winTo = utc(addDaysStr(end_date, 1));

  const [lines] = await pool.query(
    `SELECT COALESCE(si.barber_id, s.barber_id) AS barber_id, s.created_at, SUM(si.unit_price_cents * si.quantity) AS cents
     FROM sale_items si JOIN sales s ON s.id = si.sale_id
     WHERE s.salon_id = ? AND s.created_at >= ? AND s.created_at < ?
     GROUP BY si.sale_id, COALESCE(si.barber_id, s.barber_id), s.created_at`,
    [salonId, toSqlUtc(winFrom), toSqlUtc(winTo)]
  );
  // barberId null = tout le salon (courbe globale du tableau de bord) : pas de « moyenne des autres ».
  const [others] = barberId ? await pool.query('SELECT id FROM barbers WHERE salon_id = ? AND active = 1 AND id <> ?', [salonId, barberId]) : [[]];
  const otherIds = new Set(others.map((o) => o.id));
  const mine = (bid) => !barberId || bid === barberId;

  const pad2 = (n) => String(n).padStart(2, '0');
  const edges = (shift) => buckets.map((bk) => (bk.hour != null
    ? { from: parisLocalToUtcDate(addDaysStr(bk.from, shift), pad2(bk.hour) + ':00:00', tz).getTime(),
        to: bk.hour === 23 ? utc(addDaysStr(bk.from, shift + 1)).getTime() : parisLocalToUtcDate(addDaysStr(bk.from, shift), pad2(bk.hour + 1) + ':00:00', tz).getTime() }
    : { from: utc(addDaysStr(bk.from, shift)).getTime(), to: utc(addDaysStr(bk.to, shift + 1)).getTime() }));
  const cur = edges(0), prev = edges(-nDays);
  const self = buckets.map(() => 0), team = buckets.map(() => 0), before = buckets.map(() => 0);
  lines.forEach((l) => {
    const t = new Date(String(l.created_at).replace(' ', 'T') + (String(l.created_at).includes('Z') || l.created_at instanceof Date ? '' : 'Z')).getTime();
    const cents = Number(l.cents) || 0;
    for (let i = 0; i < buckets.length; i++) {
      if (t >= cur[i].from && t < cur[i].to) { if (mine(l.barber_id)) self[i] += cents; else if (otherIds.has(l.barber_id)) team[i] += cents; break; }
      if (t >= prev[i].from && t < prev[i].to) { if (mine(l.barber_id)) before[i] += cents; break; }
    }
  });
  // Jours (ou heures) pas encore arrivés : pas de point (sinon la courbe tombe à 0 € et fausse la lecture).
  const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const nowMs = Date.now();
  buckets.forEach((bk, i) => {
    if (bk.from > todayLocal || (bk.hour != null && cur[i].from > nowMs)) { self[i] = null; team[i] = null; }
  });
  let keep = buckets.map((bk, i) => i);
  if (unit === 'hour') {
    const used = buckets.map((bk, i) => i).filter((i) => (self[i] || 0) + (team[i] || 0) + (before[i] || 0) > 0);
    const lo = Math.min(8, used.length ? used[0] : 8), hi = Math.max(20, used.length ? used[used.length - 1] : 20);
    keep = keep.filter((i) => i >= lo && i <= hi);
  }
  const pick = (arr) => keep.map((i) => arr[i]);
  return {
    unit,
    labels: pick(buckets.map((bk) => (bk.hour != null ? bk.from + 'T' + pad2(bk.hour) + ':00' : bk.from))),
    ends: pick(buckets.map((bk) => bk.to)),
    barber_cents: pick(self),
    team_avg_cents: otherIds.size ? pick(team).map((c) => (c == null ? null : Math.round(c / otherIds.size))) : null,
    previous_cents: pick(before),
    team_size: otherIds.size
  };
}

/**
 * Statistiques d'un coiffeur sur une période donnée. Le client calcule
 * lui-même les bornes (start/end en ISO UTC) à partir de son fuseau
 * local — le serveur se contente de filtrer, évitant tout décalage
 * jour/heure entre le fuseau du serveur et celui du salon.
 */
router.get('/:id/stats', requireAdmin, wrap(async (req, res) => {
  const { start, end, start_date, end_date } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start et end requis (ISO)' });

  const [[owned]] = await pool.query(
    'SELECT id FROM barbers WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });

  const startD = new Date(start), endD = new Date(end);
  const core = await barberPeriodCore(req.salon.id, req.params.id, toSqlUtc(startD), toSqlUtc(endD), start_date, end_date);
  const out = Object.assign({ ok: true }, core);
  if (start_date && end_date && /^\d{4}-\d{2}-\d{2}$/.test(start_date) && /^\d{4}-\d{2}-\d{2}$/.test(end_date) && start_date <= end_date) {
    // Période précédente : même nombre de jours, juste avant (pour les « +12 % / −8 % » de chaque case).
    const nDays = daysBetween(start_date, end_date) + 1;
    const span = endD.getTime() - startD.getTime();
    const prev = await barberPeriodCore(req.salon.id, req.params.id, toSqlUtc(new Date(startD.getTime() - span)), toSqlUtc(startD),
      addDaysStr(start_date, -nDays), addDaysStr(start_date, -1));
    out.previous = {
      done_count: prev.done_count, revenue_cents: prev.revenue_cents, avg_ticket_cents: prev.avg_ticket_cents,
      addon_rate_pct: prev.addon_rate_pct, revenue_per_hour_cents: prev.revenue_per_hour_cents,
      occupancy_pct: prev.availability ? prev.availability.occupancy_pct : null,
      no_show_count: prev.no_show_count, cancelled_count: prev.cancelled_count
    };
    const settings = await getSettings(req.salon.id);
    out.series = await barberSeries(req.salon.id, req.params.id, start_date, end_date, settings.timezone);
  }
  res.json(out);
}));

/**
 * Congés / absences ponctuelles d'un coiffeur.
 */
router.get('/:id/leaves', requireAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT bl.id, bl.start_date, bl.end_date, bl.note, bl.repeat_yearly
     FROM barber_leaves bl JOIN barbers b ON b.id = bl.barber_id
     WHERE bl.barber_id = ? AND b.salon_id = ? ORDER BY bl.start_date DESC`,
    [req.params.id, req.salon.id]
  );
  res.json({ ok: true, items: rows });
}));

router.post('/:id/leaves', requireAdmin, wrap(async (req, res) => {
  const { start_date, end_date, note } = req.body;
  if (!start_date || !end_date) return res.status(400).json({ error: 'Dates de début et de fin requises' });
  if (end_date < start_date) return res.status(400).json({ error: 'La date de fin doit suivre la date de début' });

  const [[owned]] = await pool.query(
    'SELECT id FROM barbers WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });

  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO barber_leaves (id, barber_id, start_date, end_date, note) VALUES (?, ?, ?, ?, ?)',
    [id, req.params.id, start_date, end_date, note || null]
  );
  res.json({ ok: true, item: { id, start_date, end_date, note: note || null } });
}));

// Avant de cocher des jours de conge : rendez-vous a venir de CE coiffeur sur ces jours (meme controle que pour une
// fermeture du salon). Rien n'est annule : l'ecran les liste pour que le salon les gere.
router.post('/:id/leaves/preview', requireAdmin, wrap(async (req, res) => {
  const dates = Array.isArray(req.body.dates) ? Array.from(new Set(req.body.dates.map(String))) : [];
  if (!dates.length || dates.length > 500 || !dates.every(leaveDays.isDate)) return res.status(400).json({ error: 'Jours invalides' });
  const [[owned]] = await pool.query('SELECT id FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });
  const settings = await getSettings(req.salon.id);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone || 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const part = (t) => parts.find((p) => p.type === t).value;
  const nowLocal = part('year') + '-' + part('month') + '-' + part('day') + ' ' + part('hour') + ':' + part('minute') + ':00';
  const [rows] = await pool.query(
    `SELECT a.id, a.client_name, a.email, a.phone, DATE_FORMAT(a.scheduled_at, '%Y-%m-%d %H:%i') AS scheduled_at,
            ${serviceNameSql()} AS service_name, b.name AS barber_name
     FROM appointments a LEFT JOIN services s ON s.id = a.service_id LEFT JOIN barbers b ON b.id = a.barber_id
     WHERE a.salon_id = ? AND a.barber_id = ? AND DATE(a.scheduled_at) IN (?) AND a.scheduled_at >= ?
       AND a.status NOT IN ('cancelled', 'completed', 'no_show')
     ORDER BY a.scheduled_at, a.client_name`,
    [req.salon.id, req.params.id, dates, nowLocal]
  );
  res.json({ ok: true, count: rows.length, items: rows });
}));

// ---------- Jours « sans RDV » (meme calendrier que les conges) ----------
router.get('/:id/walkin-days', requireAdmin, wrap(async (req, res) => {
  const [[owned]] = await pool.query('SELECT id FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });
  const [rows] = await pool.query(
    "SELECT id, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, note, repeat_yearly FROM barber_walkin_days WHERE barber_id = ? ORDER BY start_date DESC",
    [req.params.id]
  );
  res.json({ ok: true, items: rows });
}));

// { dates, on, repeat } : passe ces jours en « sans RDV » (on) ou les remet en RDV (off).
// Regle : un jour ou le coiffeur a deja des rendez-vous a venir ne peut PAS passer en « sans RDV » ; il reste en RDV
// et ses rendez-vous sont renvoyes (blocked) pour que le salon les deplace ou les annule d'abord.
router.post('/:id/walkin-days/days', requireAdmin, wrap(async (req, res) => {
  const dates = Array.isArray(req.body.dates) ? req.body.dates.map(String) : [];
  if (!dates.length || dates.length > 500 || !dates.every(leaveDays.isDate)) return res.status(400).json({ error: 'Jours invalides' });
  const [[owned]] = await pool.query('SELECT id FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });
  const on = Boolean(req.body.on), repeat = on && Boolean(req.body.repeat);
  const settings = await getSettings(req.salon.id);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone || 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const part = (t) => parts.find((p) => p.type === t).value;
  const nowLocal = part('year') + '-' + part('month') + '-' + part('day') + ' ' + part('hour') + ':' + part('minute') + ':00';
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT start_date, end_date, note, repeat_yearly FROM barber_walkin_days WHERE barber_id = ? FOR UPDATE', [req.params.id]);
    const before = leaveDays.expand(rows);
    const map = leaveDays.applyDays(leaveDays.expand(rows), dates, on, repeat, new Date().getUTCFullYear());
    let blocked = [];
    if (on) {
      // Jours ajoutes (y compris les copies « chaque annee ») qui ont deja des rendez-vous a venir : refuses.
      const added = [...map.keys()].filter((d) => !before.has(d));
      if (added.length) {
        const [appts] = await conn.query(
          `SELECT a.id, a.client_name, a.email, a.phone, DATE_FORMAT(a.scheduled_at, '%Y-%m-%d %H:%i') AS scheduled_at, ${serviceNameSql()} AS service_name
           FROM appointments a LEFT JOIN services s ON s.id = a.service_id
           WHERE a.salon_id = ? AND a.barber_id = ? AND DATE(a.scheduled_at) IN (?) AND a.scheduled_at >= ?
             AND a.status NOT IN ('cancelled', 'completed', 'no_show')
           ORDER BY a.scheduled_at`,
          [req.salon.id, req.params.id, added, nowLocal]
        );
        blocked = appts;
        appts.forEach((a) => map.delete(a.scheduled_at.slice(0, 10)));
      }
    }
    const ranges = leaveDays.compress(map);
    await conn.query('DELETE FROM barber_walkin_days WHERE barber_id = ?', [req.params.id]);
    const items = [];
    for (const r of ranges) {
      const id = crypto.randomUUID();
      await conn.query('INSERT INTO barber_walkin_days (id, barber_id, start_date, end_date, note, repeat_yearly) VALUES (?, ?, ?, ?, ?, ?)',
        [id, req.params.id, r.start_date, r.end_date, r.note, r.repeat_yearly ? 1 : 0]);
      items.push({ id, start_date: r.start_date, end_date: r.end_date, note: r.note, repeat_yearly: r.repeat_yearly ? 1 : 0 });
    }
    await conn.commit();
    res.json({ ok: true, items: items.reverse(), blocked });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

// Calendrier annuel : { dates: ['2026-02-28', ...], on: true|false, repeat: true|false } - coche / decoche des JOURS.
// La base reste en plages ; on relit tout, on applique, on recompresse (dans une transaction).
router.post('/:id/leaves/days', requireAdmin, wrap(async (req, res) => {
  const dates = Array.isArray(req.body.dates) ? req.body.dates.map(String) : [];
  if (!dates.length || dates.length > 500 || !dates.every(leaveDays.isDate)) return res.status(400).json({ error: 'Jours invalides' });
  const [[owned]] = await pool.query('SELECT id FROM barbers WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });
  const on = Boolean(req.body.on), repeat = on && Boolean(req.body.repeat);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT start_date, end_date, note, repeat_yearly FROM barber_leaves WHERE barber_id = ? FOR UPDATE', [req.params.id]);
    const map = leaveDays.applyDays(leaveDays.expand(rows), dates, on, repeat, new Date().getUTCFullYear());
    const ranges = leaveDays.compress(map);
    await conn.query('DELETE FROM barber_leaves WHERE barber_id = ?', [req.params.id]);
    const items = [];
    for (const r of ranges) {
      const id = crypto.randomUUID();
      await conn.query('INSERT INTO barber_leaves (id, barber_id, start_date, end_date, note, repeat_yearly) VALUES (?, ?, ?, ?, ?, ?)',
        [id, req.params.id, r.start_date, r.end_date, r.note, r.repeat_yearly ? 1 : 0]);
      items.push({ id, start_date: r.start_date, end_date: r.end_date, note: r.note, repeat_yearly: r.repeat_yearly ? 1 : 0 });
    }
    await conn.commit();
    res.json({ ok: true, items: items.reverse() });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

router.delete('/:id/leaves/:leaveId', requireAdmin, wrap(async (req, res) => {
  await pool.query(
    `DELETE bl FROM barber_leaves bl JOIN barbers b ON b.id = bl.barber_id
     WHERE bl.id = ? AND bl.barber_id = ? AND b.salon_id = ?`,
    [req.params.leaveId, req.params.id, req.salon.id]
  );
  res.json({ ok: true });
}));

/**
 * Prestations et suppléments qu'un coiffeur réalise ou non.
 * Par défaut tout est activé ; on ne stocke que les exclusions.
 */
router.get('/:id/capabilities', requireAdmin, wrap(async (req, res) => {
  const [[owned]] = await pool.query(
    'SELECT id FROM barbers WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });

  const [services] = await pool.query(
    'SELECT id, name, price_cents, duration_min FROM services WHERE salon_id = ? AND active = 1 AND system_kind IS NULL ORDER BY sort_order, name',
    [req.salon.id]
  );
  const [extras] = await pool.query(
    'SELECT id, name, price_cents, duration_min FROM extras WHERE salon_id = ? AND active = 1 ORDER BY sort_order, name',
    [req.salon.id]
  );
  const [svcExcl] = await pool.query(
    'SELECT service_id FROM barber_service_exclusions WHERE barber_id = ?', [req.params.id]
  );
  const [extExcl] = await pool.query(
    'SELECT extra_id FROM barber_extra_exclusions WHERE barber_id = ?', [req.params.id]
  );
  const [svcOverrides] = await pool.query(
    'SELECT service_id, price_cents, duration_min FROM barber_service_prices WHERE barber_id = ?', [req.params.id]
  );
  const [extOverrides] = await pool.query(
    'SELECT extra_id, price_cents, duration_min FROM barber_extra_prices WHERE barber_id = ?', [req.params.id]
  );
  const disabledSvc = new Set(svcExcl.map((r) => r.service_id));
  const disabledExt = new Set(extExcl.map((r) => r.extra_id));
  const svcOverrideById = Object.fromEntries(svcOverrides.map((p) => [p.service_id, p]));
  const extOverrideById = Object.fromEntries(extOverrides.map((p) => [p.extra_id, p]));

  res.json({
    ok: true,
    services: services.map((s) => {
      const o = svcOverrideById[s.id];
      return Object.assign({}, s, {
        enabled: !disabledSvc.has(s.id),
        default_price_cents: s.price_cents,
        default_duration_min: s.duration_min,
        custom_price_cents: o && o.price_cents !== null ? o.price_cents : null,
        custom_duration_min: o && o.duration_min !== null ? o.duration_min : null
      });
    }),
    extras: extras.map((e) => {
      const o = extOverrideById[e.id];
      return Object.assign({}, e, {
        enabled: !disabledExt.has(e.id),
        default_price_cents: e.price_cents,
        default_duration_min: e.duration_min,
        custom_price_cents: o && o.price_cents !== null ? o.price_cents : null,
        custom_duration_min: o && o.duration_min !== null ? o.duration_min : null
      });
    })
  });
}));

router.put('/:id/capabilities', requireAdmin, wrap(async (req, res) => {
  const [[owned]] = await pool.query(
    'SELECT id FROM barbers WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!owned) return res.status(404).json({ error: 'Coiffeur introuvable' });

  const disabledServiceIds = Array.isArray(req.body.disabled_service_ids) ? req.body.disabled_service_ids : [];
  const disabledExtraIds = Array.isArray(req.body.disabled_extra_ids) ? req.body.disabled_extra_ids : [];
  // { [itemId]: valeur } — une valeur null/absente remet le tarif ou la
  // durée par défaut. Un item n'a une ligne enregistrée que si AU MOINS
  // un des deux (prix ou durée) est personnalisé.
  const servicePrices = req.body.service_prices && typeof req.body.service_prices === 'object' ? req.body.service_prices : {};
  const extraPrices = req.body.extra_prices && typeof req.body.extra_prices === 'object' ? req.body.extra_prices : {};
  const serviceDurations = req.body.service_durations && typeof req.body.service_durations === 'object' ? req.body.service_durations : {};
  const extraDurations = req.body.extra_durations && typeof req.body.extra_durations === 'object' ? req.body.extra_durations : {};

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
  await conn.query('DELETE FROM barber_service_exclusions WHERE barber_id = ?', [req.params.id]);
  await conn.query('DELETE FROM barber_extra_exclusions WHERE barber_id = ?', [req.params.id]);
  await conn.query('DELETE FROM barber_service_prices WHERE barber_id = ?', [req.params.id]);
  await conn.query('DELETE FROM barber_extra_prices WHERE barber_id = ?', [req.params.id]);

  if (disabledServiceIds.length) {
    await conn.query(
      'INSERT INTO barber_service_exclusions (barber_id, service_id) VALUES ?',
      [disabledServiceIds.map((id) => [req.params.id, id])]
    );
  }
  if (disabledExtraIds.length) {
    await conn.query(
      'INSERT INTO barber_extra_exclusions (barber_id, extra_id) VALUES ?',
      [disabledExtraIds.map((id) => [req.params.id, id])]
    );
  }

  function toNum(v) {
    return (v !== null && v !== undefined && v !== '' && !Number.isNaN(Number(v))) ? Math.round(Number(v)) : null;
  }

  const svcIds = new Set([...Object.keys(servicePrices), ...Object.keys(serviceDurations)]);
  const svcRows = [...svcIds]
    .map((id) => [id, toNum(servicePrices[id]), toNum(serviceDurations[id])])
    .filter(([, price, duration]) => price !== null || duration !== null)
    .map(([serviceId, price, duration]) => [req.params.id, serviceId, price, duration]);
  if (svcRows.length) {
    await conn.query(
      'INSERT INTO barber_service_prices (barber_id, service_id, price_cents, duration_min) VALUES ?',
      [svcRows]
    );
  }

  const extIds = new Set([...Object.keys(extraPrices), ...Object.keys(extraDurations)]);
  const extRows = [...extIds]
    .map((id) => [id, toNum(extraPrices[id]), toNum(extraDurations[id])])
    .filter(([, price, duration]) => price !== null || duration !== null)
    .map(([extraId, price, duration]) => [req.params.id, extraId, price, duration]);
  if (extRows.length) {
    await conn.query(
      'INSERT INTO barber_extra_prices (barber_id, extra_id, price_cents, duration_min) VALUES ?',
      [extRows]
    );
  }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  res.json({ ok: true });
}));

module.exports = router;

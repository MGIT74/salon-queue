const express = require('express');
const { thresholdsForSalon, rewardsFor } = require('../lib/loyaltyRules');
const crypto = require('crypto');
const { pool, utcIso, getSettings, parisLocalToUtcDate } = require('../db');
const { loadQueue, recompute, clientKey } = require('../lib/queueMath');
const { serviceLineTransfers, applyTransfers, salesRevenueByBarber } = require('../lib/lineAttribution');
const { promoteTodayAppointments, nowParisDatetimeString } = require('./appointments');
const requireAdmin = require('../middleware/auth');
const { verifyOwnerPassword } = require('../middleware/auth');
const readCache = require('../lib/readCache');
const requireAdminOrBarber = require('../middleware/barberAuth');
const { logActivity } = require('../lib/activityLog');
const { wrap } = require('../lib/wrap');
const { resolveServiceId } = require('../lib/extrasOnly');
const { PASSAGE_OF_LINE, saleForPassage, passageCountOfSale } = require('../lib/salePassage');
const { contactError, isValidEmail, isValidPhone } = require('../lib/contact');
const clientAccount = require('../lib/clientAccount');
const { discountsByQueueId } = require('../lib/saleDiscounts');
const { isBlocked, recordFailure, recordSuccess, signupRateLimiter } = require('../middleware/rateLimiter');

const router = express.Router();

/**
 * Rapproche chaque ligne de file avec un cadeau non utilisé pour ce
 * client (même clé que les notes), quel que soit son statut — utile
 * dès la file d'attente (le coiffeur sait avant même de commencer),
 * pas seulement à l'encaissement.
 */
async function attachGiftInfo(rows, salonId) {
  // Trié du plus ancien au plus récent : si un même client a
  // malencontreusement plusieurs cadeaux non utilisés (tests répétés,
  // ou vrais cadeaux multiples), c'est le PLUS ANCIEN qui doit sortir
  // en premier — sans ce tri, l'ordre de retour SQL n'est pas garanti
  // et pouvait faire ressortir n'importe lequel au hasard.
  const [gifts] = await pool.query(
    'SELECT * FROM gift_cards WHERE salon_id = ? AND used_at IS NULL AND voided_at IS NULL ORDER BY created_at ASC', [salonId]
  );
  if (!gifts.length) return rows;
  const giftById = {};
  const giftByKey = {};
  gifts.forEach((g) => {
    giftById[g.id] = g;
    const key = clientKey({ email: g.recipient_email, phone: g.recipient_phone, client_name: g.recipient_name });
    // Ne jamais écraser un cadeau déjà trouvé pour cette clé : le
    // premier de la boucle (donc le plus ancien, grâce au tri) reste.
    if (key && !giftByKey[key]) giftByKey[key] = g;
  });
  const toGiftPayload = (gift, explicit) => {
    let items = [];
    try { items = JSON.parse(gift.items_json || '[]'); } catch (e) { items = []; }
    return { id: gift.id, amount_cents: gift.amount_cents, items, explicit: explicit };
  };
  return rows.map((r) => {
    // Lien EXPLICITE (le client a lui-même indiqué vouloir utiliser CE
    // cadeau en le réservant avec son code) - prioritaire : cette venue
    // EST la venue prévue pour le récupérer.
    if (r.gift_card_id && giftById[r.gift_card_id]) {
      return Object.assign({}, r, { gift_card: toGiftPayload(giftById[r.gift_card_id], true) });
    }
    // Sinon, simple rapprochement par identité : ce client a AUSSI un
    // cadeau non réclamé qui traîne, mais rien n'indique qu'il vient
    // pour ça aujourd'hui - à traiter comme un rappel informatif, pas
    // comme l'objet de cette visite.
    const key = clientKey(r);
    const gift = key ? giftByKey[key] : null;
    if (!gift) return r;
    return Object.assign({}, r, { gift_card: toGiftPayload(gift, false) });
  });
}

// --- Public : état de la file (du salon résolu) --------------------------
router.get('/', wrap(async (req, res) => {
  // Calcul partagé 1,5 s entre les écrans du salon (src/lib/readCache.js) - vidé à chaque action du salon.
  let rows = await readCache.shared(req.salon.id, 'queue:' + (req.query.include_done === '1'), async () => {
    await promoteTodayAppointments(req.salon.id);
    await recompute(req.salon.id);
    // include_done=1 : utilise par la frise de l'Agenda pour placer les
    // clients sans RDV deja termines aujourd'hui - la file, par defaut,
    // n'expose que ce qui reste actionnable (attente/en cours).
    // Terminés : seulement ceux commencés depuis 36 h (le jour du salon, quel que soit son fuseau) - avant, tout
    // l'historique du salon était renvoyé à chaque rafraîchissement de l'agenda de la caisse.
    const includeDone = req.query.include_done === '1';
    const statuses = includeDone ? ['waiting', 'in_progress', 'done'] : undefined;
    let list = await loadQueue(req.salon.id, statuses, undefined, includeDone ? { doneSinceHours: 36 } : undefined);
    list = await attachGiftInfo(list, req.salon.id);
    list.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'in_progress' ? -1 : 1;
      return (a.position || 0) - (b.position || 0);
    });
    return list;
  });

  // Cette route n'exige pas d'authentification (le kiosque et l'écran
  // d'affichage en salle l'utilisent sans mot de passe) - mais renvoyait
  // jusqu'ici l'email et le téléphone de CHAQUE client de la file à
  // QUICONQUE l'appelle, authentifié ou non (aucune de ces deux pages
  // n'affiche ces champs, ils ne servaient donc qu'à fuiter). Ne les
  // inclut désormais que si l'appelant est un admin authentifié
  // (dashboard.html envoie toujours ce mot de passe) - sans bloquer la
  // requête dans le cas contraire, juste sans ces deux champs.
  const given = req.get('X-Admin-Password') || '';
  const authKey = 'queue-admin:' + req.salon.owner_id + ':' + (req.ip || 'unknown');
  const blockedFor = given ? isBlocked(authKey) : 0;
  if (blockedFor) {
    res.set('Retry-After', String(blockedFor));
    return res.status(429).json({ error: 'Trop de tentatives de connexion' });
  }
  const isAdmin = given && await verifyOwnerPassword(req.salon, given);
  if (given) {
    if (isAdmin) recordSuccess(authKey);
    else recordFailure(authKey);
  }
  if (!isAdmin) {
    rows = rows.map((r) => {
      const { email, phone, note, gift_card, ...rest } = r;
      return rest;
    });
  }

  res.json({ ok: true, queue: rows });
}));

/**
 * Coupes terminées mais pas encore encaissées, pour la caisse. Scopé au
 * coiffeur connecté par PIN (chacun encaisse ses propres clients, dans
 * l'ordre) — un admin voit tout le monde. Les encaissements "mis de
 * côté" (client parti chercher sa carte, urgence...) sont relégués à la
 * fin de la liste, pour ne jamais bloquer les suivants.
 */
/**
 * Client réglé d'AVANCE puis coupe terminée : on compare ce qui est fait (prestation + suppléments actuels)
 * à ce qui a déjà été encaissé (lignes prestation/supplément des ventes rattachées à ce passage).
 * - rien de plus : le passage est soldé (balance_paid_at posé), il disparaît de la liste ;
 * - un supplément ajouté entre-temps : le passage reste dans la liste avec balance_lines (le reste à payer).
 */
async function withPrepaidBalance(rows) {
  const prepaid = rows.filter((r) => r.prepaid_at);
  if (!prepaid.length) return rows;
  const [paidLines] = await pool.query(
    `SELECT ${PASSAGE_OF_LINE} AS queue_id, si.item_type, si.item_id, si.unit_price_cents, si.quantity FROM sales s
     JOIN sale_items si ON si.sale_id = s.id
     WHERE ${PASSAGE_OF_LINE} IN (?) AND si.item_type IN ('service', 'extra')`,
    [prepaid.map((r) => r.id)]
  );
  const settled = [];
  const out = rows.map((r) => {
    if (!r.prepaid_at) return r;
    const mine = paidLines.filter((l) => l.queue_id === r.id);
    const lines = [];
    const paidServiceIds = mine.filter((l) => l.item_type === 'service').map((l) => l.item_id);
    if (r.service && r.service.id && !paidServiceIds.includes(r.service.id)) {
      // Prestation changée après le paiement : seule la différence (si plus chère) reste due.
      const paidSvc = mine.filter((l) => l.item_type === 'service').reduce((a, l) => a + l.unit_price_cents * l.quantity, 0);
      const diff = (r.service.price_cents || 0) - paidSvc;
      if (diff > 0) lines.push({ item_type: 'service', item_id: r.service.id, item_name: r.service.name + ' (complément)', unit_price_cents: diff, quantity: 1 });
    }
    const paidExtraCount = {};
    mine.filter((l) => l.item_type === 'extra').forEach((l) => { paidExtraCount[l.item_id] = (paidExtraCount[l.item_id] || 0) + l.quantity; });
    (r.extras || []).forEach((e) => {
      if (paidExtraCount[e.id] > 0) { paidExtraCount[e.id]--; return; }
      lines.push({ item_type: 'extra', item_id: e.id, item_name: e.name, unit_price_cents: e.price_cents || 0, quantity: 1 });
    });
    const due = lines.reduce((a, l) => a + l.unit_price_cents * l.quantity, 0);
    if (due <= 0) { settled.push(r.id); return null; }
    return Object.assign({}, r, { prepaid: true, balance_lines: lines, balance_due_cents: due });
  }).filter(Boolean);
  if (settled.length) {
    await pool.query('UPDATE queue SET balance_paid_at = NOW() WHERE id IN (?) AND balance_paid_at IS NULL', [settled]);
  }
  return out;
}

router.get('/pending-payment', requireAdminOrBarber, wrap(async (req, res) => {
  let rows = await loadQueue(req.salon.id, ['done'], 'pending');
  rows = await withPrepaidBalance(rows);
  // all=1 : tout le salon (encaissement groupé : le payeur peut régler le client d'un autre coiffeur).
  if (req.actingBarberId && req.query.all !== '1') rows = rows.filter((r) => r.barber_id === req.actingBarberId);
  // Groupe de RDV (pris ensemble) : même group_id, pour proposer « Encaisser tout le groupe ».
  if (rows.length) {
    const [grp] = await pool.query(
      'SELECT promoted_queue_id, group_id FROM appointments WHERE salon_id = ? AND group_id IS NOT NULL AND promoted_queue_id IN (?)',
      [req.salon.id, rows.map((r) => r.id)]
    );
    const groupOf = {};
    grp.forEach((g) => { groupOf[g.promoted_queue_id] = g.group_id; });
    // Membres du groupe PAS ENCORE terminés aujourd'hui (en cours / en attente chez leur coiffeur, ou pas encore
    // arrivés) : la caisse prévient avant d'encaisser le groupe sans eux.
    const groupIds = [...new Set(Object.values(groupOf))];
    const notDoneByGroup = {};
    if (groupIds.length) {
      const settings = await getSettings(req.salon.id);
      const today = nowParisDatetimeString(settings.timezone).slice(0, 10);
      const [left] = await pool.query(
        `SELECT a.group_id, a.client_name, b.name AS barber_name, q.status AS queue_status, q.id AS queue_id
         FROM appointments a
         LEFT JOIN queue q ON q.id = a.promoted_queue_id
         LEFT JOIN barbers b ON b.id = COALESCE(q.barber_id, a.barber_id)
         WHERE a.salon_id = ? AND a.group_id IN (?) AND a.status = 'confirmed'
           AND ((q.id IS NULL AND a.scheduled_at >= ? AND a.scheduled_at < ? + INTERVAL 1 DAY) OR q.status IN ('waiting', 'in_progress'))
         ORDER BY a.scheduled_at`,
        [req.salon.id, groupIds, today, today]
      );
      left.forEach((m) => {
        (notDoneByGroup[m.group_id] = notDoneByGroup[m.group_id] || []).push({
          client_name: m.client_name, barber_name: m.barber_name || null, queue_id: m.queue_id || null,
          state: m.queue_status === 'in_progress' ? 'in_progress' : (m.queue_status === 'waiting' ? 'waiting' : 'not_arrived')
        });
      });
    }
    rows = rows.map((r) => Object.assign({}, r, {
      group_id: groupOf[r.id] || null,
      group_not_done: groupOf[r.id] ? (notDoneByGroup[groupOf[r.id]] || []) : []
    }));
  }
  rows = await attachGiftInfo(rows, req.salon.id);

  // Fidélité : cumulée au niveau du SALON, pas de toute l'enseigne -
  // un client vu ici n'a de points que ceux gagnés dans CE salon.
  // Un client sans compte ACTIVÉ n'est pas encore membre : la caisse
  // doit proposer d'activer sa carte (avec son accord), pas afficher
  // une récompense qui n'existe pas.
  // Plusieurs cartes : pour chaque client, ses cartes activées (publiées) avec leurs points et les paliers atteints,
  // et les cartes publiées pas encore activées (la caisse propose de les activer, avec son accord).
  const LC = require('../lib/loyaltyCards');
  const loyaltyQ = 'SELECT client_key, card_id, points FROM loyalty_accounts WHERE salon_id = ? AND activated_at IS NOT NULL';
  let [loyaltyRows] = await pool.query(loyaltyQ, [req.salon.id]);
  if (loyaltyRows.some((l) => !l.card_id)) {   // compte sans carte (ancien code) : rattaché à la 1re carte
    await LC.ensureDefaultCards();
    [loyaltyRows] = await pool.query(loyaltyQ, [req.salon.id]);
  }
  const loyaltyCards = await LC.cardsForSalon(req.salon.id, { publishedOnly: true });
  const loyaltyByKey = {};
  loyaltyRows.forEach((l) => { (loyaltyByKey[l.client_key] = loyaltyByKey[l.client_key] || []).push(l); });

  rows = rows.map((r) => {
    const key = clientKey(r);
    const mine = (key && loyaltyByKey[key]) || [];
    const cards = [];
    loyaltyCards.forEach((card) => {
      const acc = mine.find((a) => a.card_id === card.id);
      if (acc) cards.push({ card_id: card.id, name: card.name, points: acc.points, available: LC.availableTiers(card, acc.points).map((t) => t.id) });
    });
    const extra = { loyalty_member: cards.length > 0, loyalty_cards: cards,
      loyalty_missing: key ? loyaltyCards.filter((c) => !cards.some((x) => x.card_id === c.id)).map((c) => ({ card_id: c.id, name: c.name })) : [] };
    if (cards.length) {
      extra.loyalty_points = cards[0].points;
      // Ancien format (notes de la file, Mon poste) : une remise prestation / produit atteinte sur l'une des cartes.
      const lr = { service: false, product: false };
      cards.forEach((c) => {
        const card = loyaltyCards.find((x) => x.id === c.card_id);
        card.tiers.forEach((t) => { if (c.available.indexOf(t.id) !== -1) { if (t.reward === 'product_pct') lr.product = true; else lr.service = true; } });
      });
      if (lr.service || lr.product) extra.loyalty_rewards = lr;
    }
    return Object.assign({}, r, extra);
  });

  rows.sort((a, b) => {
    const aDef = Boolean(a.payment_deferred_at), bDef = Boolean(b.payment_deferred_at);
    if (aDef !== bDef) return aDef ? 1 : -1;
    return new Date(a.end_at || a.checkin_at) - new Date(b.end_at || b.checkin_at);
  });
  res.json({ ok: true, items: rows.map((r) => Object.assign({}, r, { deferred: Boolean(r.payment_deferred_at) })) });
}));

/**
 * Met de côté (ou reprend) un encaissement en attente — sans le perdre
 * ni bloquer le client suivant. Même vérification de propriété que le
 * reste (son propre client, ou non-assigné).
 */
router.post('/:id/defer-payment', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT barber_id, status, paid_at, prepaid_at, balance_paid_at, payment_deferred_at FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (req.actingBarberId && row.barber_id && row.barber_id !== req.actingBarberId) {
    return res.status(403).json({ error: "Ce n'est pas votre client." });
  }
  if (row.paid_at && !(row.prepaid_at && !row.balance_paid_at)) return res.status(409).json({ error: 'Ce client a déjà été encaissé.' });

  const newValue = row.payment_deferred_at ? null : new Date();
  await pool.query('UPDATE queue SET payment_deferred_at = ? WHERE id = ?', [newValue, req.params.id]);
  res.json({ ok: true, deferred: Boolean(newValue) });
}));

/**
 * Supprime un passage « À encaisser » qui ne sera PAS payé (ex : coupe offerte) : comme si le client n'était
 * jamais venu ni n'avait réservé. Le passage, ses suppléments/produits ET le RDV d'origine disparaissent - rien
 * dans le chiffre d'affaires ni dans les statistiques. Le compte client (espace client, proches) n'est pas touché :
 * son historique reste celui de ses venues payées. Refusé si une partie a déjà été encaissée (payé d'avance).
 */
router.delete('/:id/unpaid', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT id, client_name, barber_id, status, paid_at, prepaid_at, total_price_cents FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (req.actingBarberId && row.barber_id && row.barber_id !== req.actingBarberId) {
    return res.status(403).json({ error: "Ce n'est pas votre client." });
  }
  if (row.status !== 'done' || row.paid_at || row.prepaid_at) {
    return res.status(409).json({ error: row.prepaid_at || row.paid_at
      ? 'Ce client a déjà payé (en totalité ou d\'avance) : impossible de le supprimer, faites plutôt un remboursement.'
      : 'Seul un passage terminé et en attente d\'encaissement peut être supprimé.' });
  }
  const sale = await saleForPassage(pool, req.salon.id, row.id);
  if (sale) return res.status(409).json({ error: 'Une vente est déjà liée à ce passage : impossible de le supprimer, faites plutôt un remboursement.' });

  const [appts] = await pool.query('SELECT id FROM appointments WHERE promoted_queue_id = ? AND salon_id = ?', [row.id, req.salon.id]);
  if (appts.length) await pool.query('DELETE FROM appointments WHERE id IN (?) AND salon_id = ?', [appts.map((a) => a.id), req.salon.id]);
  await pool.query('DELETE FROM queue WHERE id = ? AND salon_id = ? AND paid_at IS NULL', [row.id, req.salon.id]);
  await recompute(req.salon.id);

  let who = '';
  if (req.actingBarberId) {
    const [[b]] = await pool.query('SELECT name FROM barbers WHERE id = ?', [req.actingBarberId]);
    if (b) who = ' par ' + b.name;
  }
  logActivity(req.salon.id, 'unpaid_delete', 'Passage non payé de "' + row.client_name + '" supprimé' + who +
    ' (' + ((Number(row.total_price_cents) || 0) / 100).toFixed(2).replace('.', ',') + ' €' + (appts.length ? ', RDV d\'origine supprimé aussi' : '') + ')');
  res.json({ ok: true, deleted: true, appointments_deleted: appts.length });
}));

/**
 * « Absent » depuis la caisse pour un RDV passé tout seul dans « À encaisser » parce que personne ne l'a
 * démarré (auto_unstarted = 1) : le client n'est pas venu -> le passage devient « absent » (comme le bouton
 * Absent du Timer), sort de la caisse et ne compte nulle part. Refusé s'il a déjà payé quoi que ce soit.
 */
router.post('/:id/unstarted-absent', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT id, client_name, barber_id, status, paid_at, prepaid_at, auto_unstarted FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (req.actingBarberId && row.barber_id && row.barber_id !== req.actingBarberId) {
    return res.status(403).json({ error: "Ce n'est pas votre client." });
  }
  if (row.status !== 'done' || !row.auto_unstarted) return res.status(409).json({ error: 'Ce passage a bien été démarré : il ne peut pas être marqué absent ici.' });
  if (row.paid_at || row.prepaid_at) return res.status(409).json({ error: 'Ce client a déjà payé : impossible de le marquer absent, faites plutôt un remboursement.' });
  const sale = await saleForPassage(pool, req.salon.id, row.id);
  if (sale) return res.status(409).json({ error: 'Une vente est déjà liée à ce passage.' });
  await pool.query(
    "UPDATE queue SET status = 'cancelled' WHERE id = ? AND salon_id = ? AND status = 'done' AND auto_unstarted = 1 AND paid_at IS NULL",
    [row.id, req.salon.id]
  );
  await recompute(req.salon.id);
  let who = '';
  if (req.actingBarberId) {
    const [[b]] = await pool.query('SELECT name FROM barbers WHERE id = ?', [req.actingBarberId]);
    if (b) who = ' par ' + b.name;
  }
  logActivity(req.salon.id, 'unstarted_absent', 'RDV non démarré de "' + row.client_name + '" marqué absent en caisse' + who);
  res.json({ ok: true });
}));

// --- Ajout manuel d'un client (admin uniquement, pas de check-in physique) ---
router.post('/manual-client', requireAdmin, wrap(async (req, res) => {
  const { client_name, email, phone, service_id } = req.body;
  if (!client_name || !String(client_name).trim()) return res.status(400).json({ error: 'Le nom est requis' });
  const contactErr = contactError({ name: client_name, email, phone }, { nameRequired: false });
  if (contactErr) return res.status(400).json({ error: contactErr });

  let totalPriceCents = null;
  let totalDurationMin = null;
  if (service_id) {
    const [[svc]] = await pool.query(
      'SELECT price_cents, duration_min FROM services WHERE id = ? AND salon_id = ?', [service_id, req.salon.id]
    );
    if (!svc) return res.status(404).json({ error: 'Prestation introuvable' });
    totalPriceCents = svc.price_cents;
    totalDurationMin = svc.duration_min;
  }

  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO queue (id, salon_id, client_name, email, phone, service_id, status, checkin_at, start_at, end_at, total_price_cents, total_duration_min)
     VALUES (?, ?, ?, ?, ?, ?, 'done', NOW(), NOW(), NOW(), ?, ?)`,
    [id, req.salon.id, String(client_name).trim(), email || null, phone || null, service_id || null, totalPriceCents, totalDurationMin]
  );
  // req.body.source === 'csv_import' : appelé en boucle par l'import CSV
  // (voir /manual-client/import-log plus bas) - une ligne de journal par
  // client noierait le journal, un seul résumé suffit pour tout le lot.
  if (req.body.source !== 'csv_import') {
    logActivity(req.salon.id, 'client_manual_add', 'Client "' + String(client_name).trim() + '" ajouté manuellement');
  }
  res.json({ ok: true, id });
}));

/**
 * Import CSV en lot : un seul appel pour jusqu'à 500 clients (au lieu d'un
 * appel par client, qui échouait en silence sur les gros fichiers). Les
 * doublons (même nom + email + téléphone déjà présents dans le salon, ou
 * répétés dans le lot) sont ignorés, donc relancer un import déjà passé
 * en partie ne recrée pas les fiches existantes.
 */
router.post('/manual-client/bulk', requireAdmin, wrap(async (req, res) => {
  const list = Array.isArray(req.body.clients) ? req.body.clients : [];
  if (list.length === 0) return res.status(400).json({ error: 'Aucun client à importer' });
  if (list.length > 500) return res.status(400).json({ error: 'Maximum 500 clients par lot' });

  const norm = (v) => String(v || '').trim().toLowerCase();
  const keyOf = (n, e, t) => norm(n) + '|' + norm(e) + '|' + String(t || '').replace(/\s+/g, '');

  const [existing] = await pool.query(
    'SELECT client_name, email, phone FROM queue WHERE salon_id = ?', [req.salon.id]
  );
  const seen = new Set(existing.map((r) => keyOf(r.client_name, r.email, r.phone)));

  const values = [];
  let skipped = 0;
  for (const c of list) {
    const name = String((c && c.name) || '').trim().slice(0, 255);
    if (!name) { skipped++; continue; }
    const email = String((c && c.email) || '').trim().slice(0, 255) || null;
    const phone = String((c && c.phone) || '').trim().slice(0, 50) || null;
    const k = keyOf(name, email, phone);
    if (seen.has(k)) { skipped++; continue; }
    seen.add(k);
    values.push([crypto.randomUUID(), req.salon.id, name, email, phone]);
  }
  if (values.length) {
    await pool.query(
      "INSERT INTO queue (id, salon_id, client_name, email, phone, status, checkin_at, start_at, end_at) VALUES " +
      values.map(() => "(?, ?, ?, ?, ?, 'done', NOW(), NOW(), NOW())").join(', '),
      values.flat()
    );
  }
  res.json({ ok: true, inserted: values.length, skipped });
}));

/**
 * Résumé unique après un import CSV (voir importClientsCsv côté
 * dashboard) : évite une ligne de journal par client importé.
 */
router.post('/manual-client/import-log', requireAdmin, wrap(async (req, res) => {
  const count = Number(req.body.count) || 0;
  if (count > 0) {
    logActivity(req.salon.id, 'client_csv_import', count + ' client' + (count > 1 ? 's' : '') + ' importé' + (count > 1 ? 's' : '') + ' depuis un fichier CSV');
  }
  res.json({ ok: true });
}));

// --- Public : check-in à la borne ---------------------------------------
// Une personne a inscrire dans la file : verifie tout AVANT d'ecrire quoi que ce soit (reutilise par l'inscription a
// plusieurs, ou tout le groupe est verifie avant la premiere ecriture). Renvoie { error, status } ou { data }.
async function validateCheckin(salonId, body, opts = {}) {
  const { client_name, email, phone, barber_id, extras } = body;
  if (!client_name) return { status: 400, error: 'Le nom est requis' };
  const contactErr = contactError({ name: client_name, email, phone });
  if (contactErr) return { status: 400, error: contactErr };
  // Sans prestation : au moins un supplement (« Supplement seul », prestation cachee - voir lib/extrasOnly).
  const resolved = await resolveServiceId(salonId, body.service_id, Array.isArray(extras) ? extras : []);
  if (resolved.error) return { status: 400, error: resolved.error };
  const service_id = resolved.id;
  // Produits proposés à la borne avant la confirmation (même règle que pour un RDV en ligne : produit du salon,
  // actif et non « caisse seulement »). Une ligne invalide est ignorée, la quantité est bornée à 1-99.
  const rawProducts = Array.isArray(body.products) ? body.products : [];
  let productSelections = [];
  if (rawProducts.length) {
    const productIds = rawProducts.map((p) => p && p.id).filter(Boolean);
    const [prodRows] = productIds.length
      ? await pool.query('SELECT id FROM products WHERE id IN (?) AND salon_id = ? AND active = 1 AND deleted_at IS NULL AND online_bookable = 1', [productIds, salonId])
      : [[]];
    const validIds = new Set(prodRows.map((r) => r.id));
    productSelections = rawProducts
      .filter((p) => p && validIds.has(p.id))
      .map((p) => ({ id: p.id, quantity: Math.min(99, Math.max(1, Number(p.quantity) || 1)) }));
  }
  if (!service_id) return { status: 400, error: 'La prestation est requise' };
  const [[service]] = await pool.query('SELECT id FROM services WHERE id = ? AND salon_id = ? AND active = 1', [service_id, salonId]);
  if (!service) return { status: 400, error: 'Prestation indisponible dans ce salon' };
  if (extras !== undefined && extras !== null && !Array.isArray(extras)) return { status: 400, error: 'Suppléments invalides' };
  if (Array.isArray(extras) && extras.length) {
    const [validExtras] = await pool.query('SELECT id FROM extras WHERE salon_id = ? AND active = 1 AND id IN (?)', [salonId, extras]);
    if (validExtras.length !== new Set(extras).size || validExtras.length !== extras.length) {
      return { status: 400, error: 'Supplément indisponible dans ce salon' };
    }
  }

  // Un même cadeau ne peut pas servir à créer plusieurs entrées actives
  // à la fois dans la file (le code ne marque rien comme "utilisé" tant
  // que le passage n'est pas réellement encaissé) — sans ce garde-fou,
  // un même code pouvait être réutilisé un nombre illimité de fois
  // avant ce moment-là. (Pas de cadeau dans une inscription a plusieurs : opts.noGift.)
  const key = opts.noGift ? null : clientKey({ email, phone, client_name });
  if (key) {
    const [[unusedGift]] = await pool.query(
      'SELECT id FROM gift_cards WHERE salon_id = ? AND used_at IS NULL AND voided_at IS NULL AND ' +
      '(recipient_email = ? OR recipient_phone = ? OR recipient_name = ?) LIMIT 1',
      [salonId, email || '', phone || '', client_name]
    );
    if (unusedGift) {
      const [existingRows] = await pool.query(
        `SELECT id, client_name, email, phone FROM queue
         WHERE salon_id = ? AND (status IN ('waiting','in_progress') OR (status = 'done' AND paid_at IS NULL))`,
        [salonId]
      );
      const alreadyActive = existingRows.some((r) => clientKey(r) === key);
      if (alreadyActive) {
        return { status: 409, error: 'Ce cadeau est déjà utilisé pour une visite en cours — impossible de le réutiliser tant que celle-ci n\'est pas terminée.' };
      }
    }
  }

  // Le coiffeur choisi (si précisé) doit appartenir à CE salon - même
  // protection que pour les RDV (appointments.js), sinon un barber_id
  // d'un autre salon (deviné/connu) était accepté tel quel.
  // Sans coiffeur = « Premier disponible » : le premier coiffeur libre le prend (ordre d'arrivee, voir /:id/start).
  const checkinBarberId = barber_id || null;
  if (checkinBarberId) {
    const [[ownedBarber]] = await pool.query(
      'SELECT id FROM barbers WHERE id = ? AND salon_id = ? AND active = 1', [checkinBarberId, salonId]
    );
    if (!ownedBarber) return { status: 404, error: 'Coiffeur introuvable' };
  }
  return { data: { client_name: String(client_name), email: email || null, phone: phone || null, service_id, barberId: checkinBarberId,
                   extras: Array.isArray(extras) ? extras : [], products: productSelections } };
}

// Ecrit une personne (deja verifiee) dans la file + l'agenda. offsetSec : decalage d'heure d'arrivee pour garder
// l'ordre d'un groupe (heure a la seconde : sans cela, deux personnes inscrites ensemble auraient la meme heure).
async function insertCheckin(salonId, d, offsetSec = 0) {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO queue (id, salon_id, client_name, email, phone, service_id, barber_id, status, checkin_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', DATE_ADD(NOW(), INTERVAL ? SECOND))`,
    [id, salonId, d.client_name, d.email, d.phone, d.service_id, d.barberId, offsetSec]
  );
  if (d.extras.length) {
    await pool.query('INSERT INTO queue_extras (queue_id, extra_id) VALUES ?', [d.extras.map((extraId) => [id, extraId])]);
  }
  if (d.products.length) {
    await pool.query('INSERT INTO queue_products (queue_id, product_id, quantity) VALUES ?', [d.products.map((p) => [id, p.id, p.quantity])]);
  }

  // Synchronise avec l'agenda "Rendez-vous" : un client venu sans RDV
  // (check-in direct à la borne) apparaît aussi dans le calendrier, à
  // l'heure présente, déjà "promu" (promoted_queue_id posé tout de
  // suite) — les deux vues restent cohérentes sans double entrée ni
  // promotion ultérieure. Pas d'email de confirmation ici : le client
  // est déjà physiquement au salon.
  const apptId = crypto.randomUUID();
  try {
    // scheduled_at est toujours exprimé en heure de salon (réglable),
    // jamais en UTC — comme pour un RDV pris en ligne. Utiliser NOW() ici
    // stockerait l'heure serveur (UTC) dans une colonne "heure locale",
    // et l'agenda (qui affiche scheduled_at tel quel, sans conversion)
    // se déciderait alors avec un décalage selon le fuseau du salon.
    const settings = await getSettings(salonId);
    await pool.query(
      `INSERT INTO appointments (id, salon_id, barber_id, client_name, email, phone, service_id, scheduled_at, status, promoted_queue_id, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, 'walkin')`,
      [apptId, salonId, d.barberId, d.client_name, d.email, d.phone, d.service_id, nowParisDatetimeString(settings.timezone), id]
    );
    if (d.extras.length) {
      await pool.query('INSERT INTO appointment_extras (appointment_id, extra_id) VALUES ?', [d.extras.map((extraId) => [apptId, extraId])]);
    }
    if (d.products.length) {
      await pool.query('INSERT INTO appointment_products (appointment_id, product_id, quantity) VALUES ?', [d.products.map((p) => [apptId, p.id, p.quantity])]);
    }
  } catch (err) {
    // La file d'attente ne doit jamais échouer à cause de l'agenda —
    // on journalise et on continue, le check-in reste prioritaire.
    console.error('[checkin] synchronisation agenda échouée:', err.message);
  }
  return id;
}

// Meme compteur pour une personne seule et pour un groupe : un groupe compte comme UNE inscription.
const checkinLimiter = signupRateLimiter('queue-checkin', { max: 12, windowMs: 15 * 60 * 1000, blockMs: 15 * 60 * 1000 });

// --- Kiosk : heure de fin (stricte) -----------------------------------------
// Un client sans RDV n'est inscrit au kiosk que si sa coupe (attente estimée + durée) finit au plus tard à la fin de
// journée de SON coiffeur :
//  - horaires généraux du salon ACTIFS ce jour-là (Réglages > Calendrier) : fin = la plus tôt entre la fermeture du
//    salon et la fin des horaires du coiffeur (un coiffeur qui part plus tôt devient complet plus tôt) ;
//  - jour DÉSACTIVÉ dans les horaires généraux (ex. dimanche) : chaque coiffeur suit ses propres horaires ;
//  - « Premier disponible » : la fin la plus tardive des coiffeurs (n'importe lequel peut le prendre).
// Fermeture exceptionnelle du salon : fermé. Aucun horaire nulle part : pas de limite. Poste et caisse : libres.
const toMinHM = (t) => Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3, 5));
const hmOf = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
async function salonDayLimits(salonId) {
  const settings = await getSettings(salonId);
  const now = nowParisDatetimeString(settings.timezone);
  const date = now.slice(0, 10), nowMin = toMinHM(now.slice(11, 16));
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  const [[closure]] = await pool.query('SELECT id FROM salon_closures WHERE salon_id = ? AND start_date <= ? AND end_date >= ? LIMIT 1', [salonId, date, date]);
  if (closure) return { limited: true, closed: true, reason: 'closure', now_min: nowMin };
  const [rows] = await pool.query('SELECT weekday, start_time, end_time, active FROM salon_schedules WHERE salon_id = ?', [salonId]);
  const gen = rows.find((r) => r.active && Number(r.weekday) === weekday) || null;
  const genOpen = gen ? toMinHM(gen.start_time) : null, genClose = gen ? toMinHM(gen.end_time) : null;
  const [barbers] = await pool.query('SELECT id FROM barbers WHERE salon_id = ? AND active = 1', [salonId]);
  const [bs] = await pool.query(
    'SELECT bs.barber_id, bs.weekday, bs.start_time, bs.end_time, bs.active FROM barber_schedules bs JOIN barbers b ON b.id = bs.barber_id WHERE b.salon_id = ?', [salonId]);
  const barberClose = {}, barberOpen = {};
  barbers.forEach((b) => {
    const own = bs.filter((x) => x.barber_id === b.id);
    const today = own.find((x) => x.active && Number(x.weekday) === weekday);
    // Horaires jamais réglés : pas de fin propre. Réglés mais pas ce jour-là : il ne travaille pas (fin = 0).
    const ownEnd = own.length ? (today ? toMinHM(today.end_time) : 0) : null;
    const ownStart = today ? toMinHM(today.start_time) : null;
    if (gen) {
      barberClose[b.id] = ownEnd === null ? genClose : Math.min(genClose, ownEnd);
      barberOpen[b.id] = Math.max(genOpen, ownStart === null ? 0 : ownStart);
    } else {
      barberClose[b.id] = ownEnd;   // null = pas de limite
      barberOpen[b.id] = ownStart === null ? 0 : ownStart;
    }
  });
  const ends = Object.values(barberClose);
  const anyClose = ends.some((e) => e === null) ? null : (ends.length ? Math.max(...ends) : null);
  const limited = !!gen || ends.some((e) => e !== null);
  const over = gen ? nowMin >= genClose : false;
  return { limited, closed: over, reason: over ? 'over' : null, now_min: nowMin, general_active: !!gen,
           open_min: genOpen, close_min: genClose, close_time: gen ? String(gen.end_time).slice(0, 5) : null,
           barber_close: barberClose, barber_open: barberOpen, any_close: anyClose };
}
function closedMessage(l) {
  if (l.reason === 'closure') return 'Le salon est fermé aujourd\'hui.';
  return 'Le salon est fermé (fermeture à ' + l.close_time + ').';
}
// Fin de journée pour ce client : celle de son coiffeur, ou la plus tardive en « Premier disponible ».
function endFor(l, barberId) {
  if (barberId) return { end: l.barber_close[barberId] === undefined ? null : l.barber_close[barberId], open: l.barber_open[barberId] || 0 };
  return { end: l.any_close, open: l.open_min || 0 };
}
// Après inscription : chaque nouveau client doit finir avant cette fin, sinon on annule l'inscription.
async function overCloseTime(salonId, ids, l) {
  if (!l.limited) return null;
  const rows = await loadQueue(salonId);
  for (const id of ids) {
    const r = rows.find((x) => x.id === id);
    if (!r) continue;
    const lim = endFor(l, r.barber_id);
    if (lim.end === null) continue;
    const start = Math.max(l.now_min + (Number(r.estimated_wait_min) || 0), lim.open);
    if (start + (Number(r.total_duration_min) || 0) > lim.end) return Object.assign({}, r, { limit_time: hmOf(lim.end) });
  }
  return null;
}
async function removeCheckin(id) {
  const [ap] = await pool.query('SELECT id FROM appointments WHERE promoted_queue_id = ?', [id]);
  for (const a of ap) {
    await pool.query('DELETE FROM appointment_extras WHERE appointment_id = ?', [a.id]);
    await pool.query('DELETE FROM appointment_products WHERE appointment_id = ?', [a.id]);
    await pool.query('DELETE FROM appointments WHERE id = ?', [a.id]);
  }
  await pool.query('DELETE FROM queue_extras WHERE queue_id = ?', [id]);
  await pool.query('DELETE FROM queue_products WHERE queue_id = ?', [id]);
  await pool.query('DELETE FROM queue WHERE id = ?', [id]);
}
function tooLateMessage(r, l, group) {
  return (group ? r.client_name + ' : ' : '') + 'plus assez de temps avant la fin de journée (' + r.limit_time + ')' +
    ' pour cette prestation' + (r.barber_id ? ' avec ce coiffeur' : '') + '. Choisissez une prestation plus courte' + (r.barber_id ? ' ou un autre coiffeur' : '') + ', ou revenez demain.';
}

// Pour le kiosk : le salon est-il ouvert, à quelle heure ferme-t-il (pour griser les coiffeurs complets).
router.get('/day-limits', wrap(async (req, res) => {
  res.json(Object.assign({ ok: true }, await salonDayLimits(req.salon.id)));
}));

router.post('/checkin', checkinLimiter, wrap(async (req, res) => {
  const v = await validateCheckin(req.salon.id, req.body);
  if (v.error) return res.status(v.status).json({ error: v.error });
  const limits = await salonDayLimits(req.salon.id);
  if (limits.closed) return res.status(409).json({ code: 'salon_closed', error: closedMessage(limits) });
  const id = await insertCheckin(req.salon.id, v.data);

  await recompute(req.salon.id);
  const late = await overCloseTime(req.salon.id, [id], limits);
  if (late) {
    await removeCheckin(id); await recompute(req.salon.id);
    return res.status(409).json({ code: 'too_late', close_time: late.limit_time, error: tooLateMessage(late, limits, false) });
  }

  const rows = await loadQueue(req.salon.id);
  const me = rows.find((r) => r.id === id);
  res.json({ ok: true, entry: me });
}));

// Inscription a plusieurs a la borne (un parent et ses enfants, des amis...) : chaque personne a sa propre place dans
// la file, avec son coiffeur ou « Premier disponible ». Tout le groupe est verifie avant d'inscrire qui que ce soit.
const MAX_GROUP = 6;
router.post('/checkin-group', checkinLimiter, wrap(async (req, res) => {
  const people = Array.isArray(req.body.people) ? req.body.people : [];
  if (!people.length) return res.status(400).json({ error: 'Ajoutez au moins une personne.' });
  if (people.length > MAX_GROUP) return res.status(400).json({ error: 'Maximum ' + MAX_GROUP + ' personnes.' });
  const email = req.body.email ? String(req.body.email).trim().slice(0, 190) : null;
  if (email && !isValidEmail(email)) return res.status(400).json({ error: 'Adresse email invalide (exemple : prenom@gmail.com).' });
  const checked = [];
  for (let i = 0; i < people.length; i++) {
    const p = people[i] || {};
    const name = String(p.name == null ? '' : p.name).replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: 'Le prénom de la personne ' + (i + 1) + ' est requis.', person_index: i });
    const v = await validateCheckin(req.salon.id, { client_name: name, email, phone: null, service_id: p.service_id, barber_id: p.barber_id,
                                                    extras: p.extras, products: p.products }, { noGift: true });
    if (v.error) return res.status(v.status).json({ error: name + ' : ' + v.error, person_index: i });
    checked.push(v.data);
  }
  const limits = await salonDayLimits(req.salon.id);
  if (limits.closed) return res.status(409).json({ code: 'salon_closed', error: closedMessage(limits) });
  const ids = [];
  for (let i = 0; i < checked.length; i++) ids.push(await insertCheckin(req.salon.id, checked[i], i));

  await recompute(req.salon.id);
  const late = await overCloseTime(req.salon.id, ids, limits);
  if (late) {
    for (const id of ids) await removeCheckin(id);
    await recompute(req.salon.id);
    return res.status(409).json({ code: 'too_late', close_time: late.limit_time, person_index: ids.indexOf(late.id), error: tooLateMessage(late, limits, true) });
  }

  const rows = await loadQueue(req.salon.id);
  res.json({ ok: true, entries: ids.map((id) => rows.find((r) => r.id === id)).filter(Boolean) });
}));

// --- Coiffeur : démarrer, terminer, annuler ------------------------------
// Coiffeur « sans RDV » aujourd'hui : mode sans RDV (visible a la borne), ou jour « sans RDV » coche dans son calendrier.
// Seuls ces coiffeurs prennent les clients de la file sans coiffeur (« Premier disponible ») ; un coiffeur en RDV ne
// les voit pas et ne peut pas les demarrer. (Un RDV sans coiffeur promu dans la file reste ouvert a tous.)
async function takesWalkinsToday(salonId, barberId) {
  if (!barberId) return false;
  const [[b]] = await pool.query('SELECT kiosk_hidden FROM barbers WHERE id = ? AND salon_id = ?', [barberId, salonId]);
  if (!b) return false;
  if (!b.kiosk_hidden) return true;
  const settings = await getSettings(salonId);
  const today = nowParisDatetimeString(settings.timezone).slice(0, 10);
  const [[day]] = await pool.query('SELECT id FROM barber_walkin_days WHERE barber_id = ? AND ? BETWEEN start_date AND end_date LIMIT 1', [barberId, today]);
  return !!day;
}

// Demarrer / terminer directement : client sans coiffeur reserve aux coiffeurs sans RDV, puis ordre d'arrivee parmi
// les clients que CE coiffeur peut prendre. forced : transfert manuel decide par l'admin (contourne les deux regles).
async function walkinOrderGuard(salonId, row, barberId, forced) {
  if (forced || !barberId) return null;
  const walkin = await takesWalkinsToday(salonId, barberId);
  if (!row.barber_id && !row.is_appointment && !walkin) {
    return { status: 403, error: 'Ce client attend le premier coiffeur disponible sans RDV : seuls les coiffeurs sans RDV aujourd\'hui peuvent le prendre.' };
  }
  const [[earlier]] = await pool.query(
    `SELECT client_name FROM queue
     WHERE salon_id = ? AND status = 'waiting' AND id != ? AND checkin_at < ?
     AND (barber_id = ? OR (barber_id IS NULL AND (is_appointment = 1 OR ?)))
     ORDER BY checkin_at ASC LIMIT 1`,
    [salonId, row.id, row.checkin_at, barberId, walkin ? 1 : 0]
  );
  if (earlier) return { status: 409, error: earlier.client_name + ' est arrivé avant et doit être pris en premier.' };
  return null;
}

// Timer de la caisse : changer l'ordre des clients SANS RDV qui attendent (glisser-deposer). Les clients recoivent les
// memes heures d'arrivee qu'avant, dans le nouvel ordre : leur place par rapport aux RDV et aux autres ne bouge pas,
// seul leur ordre entre eux change (file, borne, ecran TV, « arrive avant » suivent). Un coiffeur connecte par PIN ne
// deplace que les clients qu'il peut prendre (les siens, et ceux sans coiffeur s'il est sans RDV aujourd'hui).
router.post('/reorder', requireAdminOrBarber, wrap(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
  if (ids.length < 2 || ids.length > 100 || new Set(ids).size !== ids.length) return res.status(400).json({ error: 'Ordre invalide' });
  const [rows] = await pool.query(
    "SELECT id, barber_id, is_appointment, status, DATE_FORMAT(checkin_at, '%Y-%m-%d %H:%i:%s') AS t FROM queue WHERE salon_id = ? AND id IN (?)",
    [req.salon.id, ids]
  );
  if (rows.length !== ids.length) return res.status(404).json({ error: 'Client introuvable' });
  if (rows.some((r) => r.status !== 'waiting')) return res.status(409).json({ error: 'Un de ces clients n\'attend plus : rafraîchissez la liste.' });
  if (rows.some((r) => r.is_appointment)) return res.status(400).json({ error: 'Seuls les clients sans RDV peuvent être déplacés.' });
  if (req.actingBarberId) {
    const walkin = await takesWalkinsToday(req.salon.id, req.actingBarberId);
    if (rows.some((r) => (r.barber_id ? r.barber_id !== req.actingBarberId : !walkin))) {
      return res.status(403).json({ error: 'Vous ne pouvez déplacer que vos propres clients.' });
    }
  }
  // Memes heures, nouvel ordre ; une seconde d'ecart minimum pour que l'ordre soit toujours net.
  const times = rows.map((r) => r.t).sort();
  const toSec = (t) => Math.floor(new Date(t.replace(' ', 'T') + 'Z').getTime() / 1000);
  let prev = -Infinity;
  for (let i = 0; i < ids.length; i++) {
    const sec = Math.max(toSec(times[i]), prev + 1);
    prev = sec;
    const iso = new Date(sec * 1000).toISOString().slice(0, 19).replace('T', ' ');
    await pool.query('UPDATE queue SET checkin_at = ? WHERE id = ? AND salon_id = ?', [iso, ids[i], req.salon.id]);
  }
  await recompute(req.salon.id);
  res.json({ ok: true });
}));

router.post('/:id/start', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT id, barber_id, checkin_at, status, is_appointment FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (!["waiting"].includes(row.status)) return res.status(409).json({ error: 'Transition de statut impossible' });

  // Un coiffeur connecté par PIN (pas admin) ne peut agir qu'au nom du
  // coiffeur actif (bulle sélectionnée - lui-même par défaut), et
  // seulement sur un client déjà assigné à ce coiffeur ou non-assigné —
  // jamais démarrer le client de quelqu'un d'autre.
  if (req.actingBarberId) {
    if (row.barber_id && row.barber_id !== req.actingBarberId) {
      return res.status(403).json({ error: 'Ce client attend un autre coiffeur.' });
    }
  }

  const barberId = req.actingBarberId || req.body.barber_id || row.barber_id || null;

  if (barberId) {
    const [[busy]] = await pool.query(
      "SELECT id, client_name FROM queue WHERE barber_id = ? AND salon_id = ? AND status = 'in_progress' LIMIT 1",
      [barberId, req.salon.id]
    );
    if (busy) {
      return res.status(409).json({
        error: 'Ce coiffeur a déjà une coupe en cours (' + busy.client_name + ').'
      });
    }

    // Respect de l'ordre d'arrivée : un client arrivé avant, éligible au
    // même coiffeur (assigné à lui, ou sans coiffeur s'il est sans RDV aujourd'hui),
    // doit être pris en premier — sauf s'il attend spécifiquement quelqu'un d'autre, ou
    // si c'est un transfert manuel décidé par le staff (force_transfer,
    // réservé à l'admin — un coiffeur seul via son PIN ne peut pas
    // s'auto-attribuer ce contournement).
    const guard = await walkinOrderGuard(req.salon.id, row, barberId, req.body.force_transfer && !req.barberId);
    if (guard) return res.status(guard.status).json({ error: guard.error });
  }

  await pool.query(
    "UPDATE queue SET status = 'in_progress', start_at = NOW(), barber_id = COALESCE(?, barber_id) WHERE id = ? AND salon_id = ? AND status = 'waiting'",
    [barberId, req.params.id, req.salon.id]
  );
  // Répercute le coiffeur finalement retenu sur l'entrée d'agenda liée
  // (walk-in synchronisé, ou RDV "premier disponible" promu), pour que
  // le calendrier affiche le bon nom dès que la coupe démarre.
  if (barberId) {
    await pool.query(
      'UPDATE appointments SET barber_id = COALESCE(barber_id, ?) WHERE promoted_queue_id = ?',
      [barberId, req.params.id]
    );
  }
  await recompute(req.salon.id);
  res.json({ ok: true });
}));

/**
 * Pour un coiffeur avec le Timer désactivé : passe directement de
 * "en attente" à "terminé" (prêt à encaisser), sans passer par "en
 * cours" - pas de start_at pose, donc pas de duree "reelle" suivie
 * pour ce client (le classement 'Rapidite' du Dashboard exclut deja
 * les lignes sans start_at, donc aucune fausse duree quasi-nulle n'y
 * apparait). Meme respect de l'ordre d'arrivee que /start.
 */
router.post('/:id/quick-finish', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT id, barber_id, checkin_at, status, is_appointment FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (!["waiting"].includes(row.status)) return res.status(409).json({ error: 'Transition de statut impossible' });

  if (req.actingBarberId) {
    if (row.barber_id && row.barber_id !== req.actingBarberId) {
      return res.status(403).json({ error: 'Ce client attend un autre coiffeur.' });
    }
  }
  const barberId = req.actingBarberId || req.body.barber_id || row.barber_id || null;

  const guard = await walkinOrderGuard(req.salon.id, row, barberId, req.body.force_transfer && !req.barberId);
  if (guard) return res.status(guard.status).json({ error: guard.error });

  await pool.query(
    "UPDATE queue SET status = 'done', end_at = NOW(), barber_id = COALESCE(?, barber_id) WHERE id = ? AND salon_id = ? AND status = 'waiting'",
    [barberId, req.params.id, req.salon.id]
  );
  if (barberId) {
    await pool.query(
      'UPDATE appointments SET barber_id = COALESCE(barber_id, ?) WHERE promoted_queue_id = ?',
      [barberId, req.params.id]
    );
  }
  await recompute(req.salon.id);
  res.json({ ok: true });
}));

/**
 * « Je l'ai pris » / « Pris par un collegue » : un client de la file (avec ou sans RDV, avec un coiffeur ou
 * « premier disponible ») a ete pris en vrai par un autre coiffeur.
 * N'importe quel coiffeur peut le signaler : celui qui l'a pris (barber_id = lui), ou celui qui l'avait
 * (« Pris par un collegue ? », barber_id = le collegue). Le client passe chez le preneur : coupe demarree
 * (mode 'start') ou deja faite, a encaisser (mode 'done'). L'autre coiffeur est seulement prevenu (taken-notices).
 */
router.post('/:id/taken', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT id, client_name, barber_id, status, is_appointment FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (row.status !== 'waiting') return res.status(409).json({ error: 'Ce client n\'attend plus : rafraîchissez la liste.' });
  const takerId = String(req.body.barber_id || req.actingBarberId || '');
  if (!takerId || takerId === row.barber_id) return res.status(400).json({ error: 'Choisissez le coiffeur qui a pris ce client.' });
  // Coiffeur par PIN : il signale soit qu'IL l'a pris, soit que SON client a ete pris par un collegue.
  // Client « premier disponible » (sans coiffeur) : n'importe quel coiffeur peut dire qui l'a pris.
  if (req.actingBarberId && row.barber_id && req.actingBarberId !== takerId && req.actingBarberId !== row.barber_id) {
    return res.status(403).json({ error: "Ce n'est ni votre client, ni vous qui l'avez pris." });
  }
  const [[taker]] = await pool.query('SELECT id, name FROM barbers WHERE id = ? AND salon_id = ? AND active = 1', [takerId, req.salon.id]);
  if (!taker) return res.status(404).json({ error: 'Coiffeur introuvable' });
  const mode = req.body.mode === 'done' ? 'done' : 'start';
  if (mode === 'start') {
    const [[busy]] = await pool.query(
      "SELECT client_name FROM queue WHERE barber_id = ? AND salon_id = ? AND status = 'in_progress' LIMIT 1", [takerId, req.salon.id]);
    if (busy) return res.status(409).json({ code: 'busy', error: taker.name + ' a déjà une coupe en cours (' + busy.client_name + ') : choisissez « Déjà fait ».' });
  }
  const reporter = req.actingBarberId || null;
  const [upd] = await pool.query(
    mode === 'start'
      ? "UPDATE queue SET status = 'in_progress', start_at = NOW(), barber_id = ?, taken_from_barber_id = ?, taken_by_barber_id = ?, taken_at = NOW() WHERE id = ? AND salon_id = ? AND status = 'waiting'"
      : "UPDATE queue SET status = 'done', end_at = NOW(), barber_id = ?, taken_from_barber_id = ?, taken_by_barber_id = ?, taken_at = NOW() WHERE id = ? AND salon_id = ? AND status = 'waiting'",
    [takerId, row.barber_id, reporter, row.id, req.salon.id]
  );
  if (!upd.affectedRows) return res.status(409).json({ error: 'Ce client n\'attend plus : rafraîchissez la liste.' });
  await pool.query('UPDATE appointments SET barber_id = ? WHERE promoted_queue_id = ? AND salon_id = ?', [takerId, row.id, req.salon.id]);
  const [[from]] = row.barber_id ? await pool.query('SELECT name FROM barbers WHERE id = ?', [row.barber_id]) : [[null]];
  const [[rep]] = reporter ? await pool.query('SELECT name FROM barbers WHERE id = ?', [reporter]) : [[null]];
  logActivity(req.salon.id, 'client_taken',
    taker.name + ' a pris "' + row.client_name + '" (attendait ' + (from ? from.name : 'le premier disponible') + ')' + (mode === 'done' ? ', déjà fait' : ''),
    rep ? rep.name : 'Admin');
  await recompute(req.salon.id);
  res.json({ ok: true, mode, taker: taker.name });
}));

/** Messages « Bob a pris Karim » du jour pour le coiffeur connecte (sauf ceux qu'il a signales lui-meme). */
router.get('/taken-notices', requireAdminOrBarber, wrap(async (req, res) => {
  const meId = req.actingBarberId;
  if (!meId) return res.json({ items: [] });
  const [rows] = await pool.query(
    `SELECT q.id, q.client_name, q.taken_at, q.taken_from_barber_id, q.barber_id, q.taken_by_barber_id,
            bf.name AS from_name, bt.name AS to_name, br.name AS reporter_name
     FROM queue q
     LEFT JOIN barbers bf ON bf.id = q.taken_from_barber_id
     LEFT JOIN barbers bt ON bt.id = q.barber_id
     LEFT JOIN barbers br ON br.id = q.taken_by_barber_id
     WHERE q.salon_id = ? AND q.taken_at >= NOW() - INTERVAL 12 HOUR
       AND (q.taken_from_barber_id = ? OR q.barber_id = ?) AND (q.taken_by_barber_id IS NULL OR q.taken_by_barber_id != ?)
     ORDER BY q.taken_at`,
    [req.salon.id, meId, meId, meId]
  );
  res.json({ items: rows.map((r) => ({
    id: r.id, client_name: r.client_name, at: utcIso(r.taken_at),
    from_id: r.taken_from_barber_id, to_id: r.barber_id, reporter_id: r.taken_by_barber_id,
    lost: r.taken_from_barber_id === meId,   // vrai : on m'a pris mon client ; faux : on m'a attribue un client
    from_name: r.from_name, to_name: r.to_name, reporter_name: r.reporter_name
  })) });
}));

router.post('/:id/finish', requireAdminOrBarber, wrap(async (req, res) => {
  const [[currentState]] = await pool.query('SELECT status FROM queue WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!currentState) return res.status(404).json({ error: 'Client introuvable' });
  if (!['in_progress'].includes(currentState.status)) return res.status(409).json({ error: 'Transition de statut impossible' });
  if (req.actingBarberId) {
    const [[row]] = await pool.query(
      'SELECT barber_id, status FROM queue WHERE id = ? AND salon_id = ?',
      [req.params.id, req.salon.id]
    );
    if (!row) return res.status(404).json({ error: 'Client introuvable' });
    if (!["in_progress"].includes(row.status)) return res.status(409).json({ error: 'Transition de statut impossible' });
    if (row.barber_id !== req.actingBarberId) {
      return res.status(403).json({ error: "Ce n'est pas votre client en cours." });
    }
  }
  await pool.query(
    "UPDATE queue SET status = 'done', end_at = NOW() WHERE id = ? AND salon_id = ? AND status = 'in_progress'",
    [req.params.id, req.salon.id]
  );
  await recompute(req.salon.id);
  res.json({ ok: true });
}));

router.post('/:id/cancel', requireAdminOrBarber, wrap(async (req, res) => {
  const [[currentState]] = await pool.query('SELECT status FROM queue WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (!currentState) return res.status(404).json({ error: 'Client introuvable' });
  if (!['waiting', 'in_progress'].includes(currentState.status)) return res.status(409).json({ error: 'Transition de statut impossible' });
  if (req.actingBarberId) {
    const [[row]] = await pool.query(
      'SELECT barber_id, status FROM queue WHERE id = ? AND salon_id = ?',
      [req.params.id, req.salon.id]
    );
    if (!row) return res.status(404).json({ error: 'Client introuvable' });
    if (!["waiting","in_progress"].includes(row.status)) return res.status(409).json({ error: 'Transition de statut impossible' });
    if (row.barber_id && row.barber_id !== req.actingBarberId) {
      return res.status(403).json({ error: "Ce n'est pas votre client." });
    }
  }
  // Le client ayant prévenu est une annulation, pas une absence.
  // Conserver le comportement historique de « Absent » pour les autres appels.
  const notified = req.body && req.body.reason === 'client_notified';
  if (notified) {
    const [[linked]] = await pool.query(
      'SELECT id FROM appointments WHERE promoted_queue_id = ? AND salon_id = ? AND status = ? LIMIT 1',
      [req.params.id, req.salon.id, 'confirmed']
    );
    if (!linked) return res.status(409).json({ error: 'Annulation téléphonique réservée aux rendez-vous.' });
    const sale = await saleForPassage(pool, req.salon.id, req.params.id);
    if (sale) return res.status(409).json({ error: 'Rendez-vous encaissé : régularisez ou remboursez avant annulation.' });
  }
  await pool.query(
    "UPDATE queue SET status = 'cancelled' WHERE id = ? AND salon_id = ? AND status IN ('waiting','in_progress')",
    [req.params.id, req.salon.id]
  );
  if (notified) {
    await pool.query(
      // Le client a prévenu le salon (téléphone...) : annulé par le client, noté par la personne de l'équipe.
      "UPDATE appointments SET status = 'cancelled', cancelled_by = 'client', cancelled_via = 'phone', cancelled_by_name = ?, cancelled_at = UTC_TIMESTAMP() WHERE promoted_queue_id = ? AND salon_id = ? AND status = 'confirmed'",
      [req.barberId ? ((await pool.query('SELECT name FROM barbers WHERE id = ?', [req.barberId]))[0][0] || {}).name || 'un coiffeur' : "l'admin", req.params.id, req.salon.id]
    );
  }
  await recompute(req.salon.id);
  res.json({ ok: true });
}));

// --- Coiffeur : modifier prestation et suppléments en cours de route -----
router.put('/:id', requireAdminOrBarber, wrap(async (req, res) => {
  const [[existing]] = await pool.query(
    'SELECT barber_id, status, client_name, email, phone, prepaid_at, balance_paid_at FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!existing) return res.status(404).json({ error: 'Client introuvable' });

  const { service_id, extras, barber_id, client_name, email, phone } = req.body;
  // Tous les coiffeurs authentifiés du salon peuvent corriger les coordonnées
  // d'un RDV de collègue, sans obtenir le droit de modifier sa prestation,
  // ses suppléments ou son affectation dans la file.
  const contactOnly = !service_id && extras === undefined && barber_id === undefined &&
    (client_name !== undefined || email !== undefined || phone !== undefined) &&
    Object.keys(req.body || {}).every((key) => ['client_name', 'email', 'phone'].includes(key));
  // Client « premier disponible » pas encore commencé : n'importe quel coiffeur peut corriger sa prestation.
  const freeWaiting = !existing.barber_id && existing.status === 'waiting';
  if (req.actingBarberId && existing.barber_id !== req.actingBarberId && !contactOnly && !freeWaiting) {
    return res.status(403).json({ error: "Ce n'est pas votre client." });
  }
  // Fiche modifiee : chaque coordonnee saisie doit etre valide (un champ vide reste permis).
  const contactErr = contactError({ name: client_name, email, phone }, { nameRequired: false });
  if (contactErr) return res.status(400).json({ error: contactErr });
  const paidSale = await saleForPassage(pool, req.salon.id, req.params.id);
  // Exception : un client payé D'AVANCE et pas encore terminé peut recevoir un supplément pendant sa coupe ;
  // la différence est réglée à la fin (« reste à payer », cf. sales.js balance).
  const prepaidOpen = existing.prepaid_at && !existing.balance_paid_at && (existing.status === 'waiting' || existing.status === 'in_progress');
  if (paidSale && !prepaidOpen) return res.status(409).json({ error: 'Passage déjà encaissé : modification interdite. Contactez le gérant.' });
  if (service_id) {
    const [[validService]] = await pool.query('SELECT id FROM services WHERE id = ? AND salon_id = ?', [service_id, req.salon.id]);
    if (!validService) return res.status(400).json({ error: 'Prestation invalide pour ce salon' });
  }
  if (extras !== undefined && !Array.isArray(extras)) return res.status(400).json({ error: 'Suppléments invalides' });
  if (Array.isArray(extras) && extras.length) {
    const [validExtras] = await pool.query('SELECT id FROM extras WHERE salon_id = ? AND id IN (?)', [req.salon.id, extras]);
    if (validExtras.length !== extras.length || new Set(extras).size !== extras.length) {
      return res.status(400).json({ error: 'Supplément invalide pour ce salon' });
    }
  }


  // Un coiffeur ne peut pas ajouter un supplément à une coupe EN COURS
  // s'il y a déjà quelqu'un qui attend son tour derrière lui — ça le
  // retarderait sans qu'il le sache à l'avance. On ne bloque que
  // l'AJOUT (la liste s'agrandit), pas le retrait d'un supplément.
  if (req.actingBarberId && Array.isArray(extras) && existing.status === 'in_progress') {
    const [[{ n: currentExtrasCount }]] = await pool.query(
      'SELECT COUNT(*) AS n FROM queue_extras WHERE queue_id = ?', [req.params.id]
    );
    if (extras.length > currentExtrasCount) {
      const walkinNow = await takesWalkinsToday(req.salon.id, req.actingBarberId);
      const [[nextWaiting]] = await pool.query(
        `SELECT id FROM queue WHERE salon_id = ? AND status = 'waiting'
         AND (barber_id = ? OR (barber_id IS NULL AND (is_appointment = 1 OR ?))) LIMIT 1`,
        [req.salon.id, req.actingBarberId, walkinNow ? 1 : 0]
      );
      if (nextWaiting) {
        return res.status(409).json({
          error: 'Un client attend déjà son tour — ajouter un supplément le retarderait.'
        });
      }
    }
  }

  const sets = [];
  const params = [];
  if (service_id) { sets.push('service_id = ?'); params.push(service_id); }
  if (barber_id !== undefined && !req.barberId) {
    if (barber_id) {
      // Le coiffeur choisi doit appartenir à CE salon - même protection
      // que pour les RDV et le check-in kiosk.
      const [[ownedBarber]] = await pool.query(
        'SELECT id FROM barbers WHERE id = ? AND salon_id = ? AND active = 1', [barber_id, req.salon.id]
      );
      if (!ownedBarber) return res.status(404).json({ error: 'Coiffeur introuvable' });
    }
    sets.push('barber_id = ?'); params.push(barber_id || null);
  }

  // Le coiffeur peut corriger les coordonnées de son propre client.
  // Le contrôle d'appartenance au coiffeur a déjà été effectué ci-dessus.
  if (client_name !== undefined) {
    if (!String(client_name).trim()) return res.status(400).json({ error: 'Le nom est requis' });
    sets.push('client_name = ?'); params.push(String(client_name).trim());
  }
  if (email !== undefined) { sets.push('email = ?'); params.push(email ? String(email).trim() : null); }
  if (phone !== undefined) { sets.push('phone = ?'); params.push(phone ? String(phone).trim() : null); }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
  if (sets.length) {
    params.push(req.params.id, req.salon.id);
    await conn.query(`UPDATE queue SET ${sets.join(', ')} WHERE id = ? AND salon_id = ?`, params);
  }

  if (Array.isArray(extras)) {
    await conn.query('DELETE FROM queue_extras WHERE queue_id = ?', [req.params.id]);
    if (extras.length) {
      const values = extras.map((extraId) => [req.params.id, extraId]);
      await conn.query('INSERT INTO queue_extras (queue_id, extra_id) VALUES ?', [values]);
    }
  }

  // Répercute les mêmes changements sur l'entrée d'agenda liée (si elle
  // existe), pour qu'un changement de prestation/suppléments en cours de
  // route reste visible et exact dans le calendrier Rendez-vous.
  const [[linkedAppt]] = await conn.query(
    'SELECT id FROM appointments WHERE promoted_queue_id = ?', [req.params.id]
  );
  if (linkedAppt) {
    // Conserver le rendez-vous et la file synchronisés après correction du client.
    const apptContactSets = [];
    const apptContactParams = [];
    if (client_name !== undefined) { apptContactSets.push('client_name = ?'); apptContactParams.push(String(client_name).trim()); }
    if (email !== undefined) { apptContactSets.push('email = ?'); apptContactParams.push(email ? String(email).trim() : null); }
    if (phone !== undefined) { apptContactSets.push('phone = ?'); apptContactParams.push(phone ? String(phone).trim() : null); }
    if (apptContactSets.length) {
      apptContactParams.push(linkedAppt.id, req.salon.id);
      await conn.query('UPDATE appointments SET ' + apptContactSets.join(', ') + ' WHERE id = ? AND salon_id = ?', apptContactParams);
    }
    if (service_id) {
      await conn.query('UPDATE appointments SET service_id = ? WHERE id = ?', [service_id, linkedAppt.id]);
    }
    if (Array.isArray(extras)) {
      await conn.query('DELETE FROM appointment_extras WHERE appointment_id = ?', [linkedAppt.id]);
      if (extras.length) {
        await conn.query(
          'INSERT INTO appointment_extras (appointment_id, extra_id) VALUES ?',
          [extras.map((extraId) => [linkedAppt.id, extraId])]
        );
      }
    }
  }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await recompute(req.salon.id);
  res.json({ ok: true });
}));

// --- Chiffre d'affaires du jour -------------------------------------------
/**
 * Jours du SALON (fuseau réglé), pas jours UTC : CURDATE() de la base coupait la journée à 2h du matin
 * (heure de Paris), et l'« encaissé aujourd'hui » ne correspondait pas au Z. Renvoie le début (UTC, format
 * des colonnes created_at / end_at) du jour du salon décalé de `offset` jours, et la date du salon.
 */
async function salonDays(salonId) {
  const tz = (await getSettings(salonId)).timezone || 'Europe/Paris';
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = fmt.format(new Date());
  const shift = (n) => { const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const startSql = (n) => parisLocalToUtcDate(shift(n), '00:00:00', tz).toISOString().slice(0, 19).replace('T', ' ');
  const dayOf = (utcSql) => fmt.format(new Date(String(utcSql).replace(' ', 'T') + 'Z'));
  return { tz, today, shift, startSql, dayOf };
}

// Encaissé aujourd'hui = TOUTES les ventes de la caisse du jour (passages, tickets de comptoir, produits,
// cadeaux vendus) - exactement ce que compte le ticket Z - et plus seulement les passages de la file.
router.get('/stats/today', requireAdmin, wrap(async (req, res) => {
  const d = await salonDays(req.salon.id);
  const [[sold]] = await pool.query(
    'SELECT COALESCE(SUM(total_price_cents), 0) AS revenue_cents, COUNT(*) AS sales_count FROM sales WHERE salon_id = ? AND created_at >= ?',
    [req.salon.id, d.startSql(0)]
  );
  const [[row]] = await pool.query(
    "SELECT COUNT(*) AS done_count FROM queue WHERE salon_id = ? AND status = 'done' AND NOT (auto_unstarted = 1 AND paid_at IS NULL AND prepaid_at IS NULL) AND end_at >= ?",
    [req.salon.id, d.startSql(0)]
  );
  res.json({ ok: true, done: Number(row.done_count), revenue_cents: Number(sold.revenue_cents), sales_count: Number(sold.sales_count) });
}));

/**
 * Pour l'onglet Dashboard : CA + nombre de prestations terminées par
 * jour sur les 7 derniers jours (pour le graphique en barres), et le
 * coiffeur ayant généré le plus de CA aujourd'hui (pour la carte
 * "profil"). Un seul appel plutôt que plusieurs, pour un chargement
 * rapide de la page d'accueil.
 */
router.get('/stats/week', requireAdmin, wrap(async (req, res) => {
  // CA par jour (7 derniers jours du salon) = toutes les ventes de la caisse ; passages = file d'attente.
  const sd = await salonDays(req.salon.id);
  const todaySql = sd.startSql(0);
  const byDay = {};
  for (let i = 6; i >= 0; i--) byDay[sd.shift(-i)] = { date: sd.shift(-i), revenue_cents: 0, done_count: 0 };
  const [saleRows] = await pool.query('SELECT created_at, total_price_cents FROM sales WHERE salon_id = ? AND created_at >= ?', [req.salon.id, sd.startSql(-6)]);
  saleRows.forEach((r) => { const k = sd.dayOf(r.created_at); if (byDay[k]) byDay[k].revenue_cents += Number(r.total_price_cents) || 0; });
  const [doneRows] = await pool.query("SELECT end_at FROM queue WHERE salon_id = ? AND status = 'done' AND NOT (auto_unstarted = 1 AND paid_at IS NULL AND prepaid_at IS NULL) AND end_at >= ?", [req.salon.id, sd.startSql(-6)]);
  doneRows.forEach((r) => { const k = sd.dayOf(r.end_at); if (byDay[k]) byDay[k].done_count += 1; });
  const days = Object.values(byDay);

  const [byRevenueAll] = await pool.query(
    `SELECT b.id, b.name, b.photo_url, COALESCE(SUM(q.total_price_cents), 0) AS revenue_cents, COUNT(*) AS done_count
     FROM queue q JOIN barbers b ON b.id = q.barber_id
     WHERE q.salon_id = ? AND q.status = 'done' AND NOT (q.auto_unstarted = 1 AND q.paid_at IS NULL AND q.prepaid_at IS NULL) AND q.end_at >= ?
     GROUP BY b.id ORDER BY revenue_cents DESC`,
    [req.salon.id, todaySql]
  );
  // Lignes de ticket attribuees a un autre coiffeur que celui du passage (voir lineAttribution.js), puis top 3.
  const revMap = new Map();
  byRevenueAll.forEach((r) => revMap.set(r.id, { name: r.name, photo_url: r.photo_url, count: Number(r.done_count), cents: Number(r.revenue_cents) }));
  applyTransfers(revMap, await serviceLineTransfers(pool, req.salon.id, { fromSql: todaySql }));
  const [photoRows] = await pool.query('SELECT id, name, photo_url FROM barbers WHERE salon_id = ?', [req.salon.id]);
  const photoById = Object.fromEntries(photoRows.map((b) => [b.id, b]));
  // Classement par chiffre d'affaires ENCAISSÉ au nom de chaque coiffeur : prestations + suppléments + produits,
  // ligne par ligne, depuis les ventes de la caisse (passages de la file ou ventes de comptoir). Le nombre de
  // passages reste celui de la file.
  const soldMap = await salesRevenueByBarber(pool, req.salon.id, { fromSql: todaySql });
  const ids = new Set([...revMap.keys(), ...soldMap.keys()]);
  const byRevenue = [...ids]
    .filter((id) => id && photoById[id])
    .map((id) => {
      const sold = soldMap.get(id);
      const q = revMap.get(id);
      return {
        id, name: photoById[id].name, photo_url: photoById[id].photo_url,
        revenue_cents: sold ? sold.service_cents + sold.product_cents : 0,
        done_count: Math.max(0, q ? q.count : 0)
      };
    })
    .filter((r) => r.done_count > 0 || r.revenue_cents > 0)
    .sort((a, b) => b.revenue_cents - a.revenue_cents)
    .slice(0, 3);

  // Vitesse : duree REELLE (start_at -> end_at), pas la duree prevue au
  // catalogue - c'est la vraie rapidite d'execution qui nous interesse
  // ici. Plus la moyenne est basse, plus le coiffeur est rapide.
  const [bySpeed] = await pool.query(
    `SELECT b.id, b.name, b.photo_url, AVG(TIMESTAMPDIFF(MINUTE, q.start_at, q.end_at)) AS avg_minutes, COUNT(*) AS done_count
     FROM queue q JOIN barbers b ON b.id = q.barber_id
     WHERE q.salon_id = ? AND q.status = 'done' AND NOT (q.auto_unstarted = 1 AND q.paid_at IS NULL AND q.prepaid_at IS NULL) AND q.end_at >= ? AND q.start_at IS NOT NULL
     GROUP BY b.id ORDER BY avg_minutes ASC LIMIT 3`,
    [req.salon.id, todaySql]
  );

  // Ventes de produits : attribuees a sale_items.barber_id (qui coiffeur a
  // fait la vente au moment du ticket), avec repli sur sales.barber_id
  // pour les tickets plus anciens d'avant l'ajout de cette colonne.
  const [byProducts] = await pool.query(
    `SELECT b.id, b.name, b.photo_url,
            COALESCE(SUM(si.unit_price_cents * si.quantity), 0) AS product_revenue_cents,
            COALESCE(SUM(si.quantity), 0) AS product_count
     FROM sale_items si
     JOIN sales s ON s.id = si.sale_id
     JOIN barbers b ON b.id = COALESCE(si.barber_id, s.barber_id)
     WHERE s.salon_id = ? AND si.item_type = 'product' AND s.created_at >= ?
     GROUP BY b.id ORDER BY product_revenue_cents DESC LIMIT 3`,
    [req.salon.id, todaySql]
  );

  res.json({
    ok: true,
    days: days,
    leaderboard: {
      by_revenue: byRevenue.map((r) => ({
        id: r.id, name: r.name, photo_url: r.photo_url,
        revenue_cents: Number(r.revenue_cents), done_count: Number(r.done_count)
      })),
      by_speed: bySpeed.map((r) => ({
        id: r.id, name: r.name, photo_url: r.photo_url,
        avg_minutes: Math.round(Number(r.avg_minutes)), done_count: Number(r.done_count)
      })),
      by_products: byProducts.map((r) => ({
        id: r.id, name: r.name, photo_url: r.photo_url,
        product_revenue_cents: Number(r.product_revenue_cents), product_count: Number(r.product_count)
      }))
    }
  });
}));

// --- Coiffeur : historique complet des clients (tous statuts) -----------
router.get('/history', requireAdmin, wrap(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 25));
  const offset = (page - 1) * perPage;

  const conditions = ['q.salon_id = ?'];
  const params = [req.salon.id];

  if (req.query.date_from) {
    conditions.push('q.checkin_at >= ?');
    params.push(req.query.date_from + ' 00:00:00');
  }
  if (req.query.date_to) {
    conditions.push('q.checkin_at <= ?');
    params.push(req.query.date_to + ' 23:59:59');
  }
  // Fiche d'un coiffeur : seulement ses passages.
  if (req.query.barber_id) {
    conditions.push('q.barber_id = ?');
    params.push(req.query.barber_id);
  }
  // Statut (menu Clients, même filtre que Rendez-vous) : en attente, en cours, terminé, absent (pas venu, sans
  // prévenir), annulé (RDV lié annulé) et l'origine de l'annulation : client / salon / inconnue.
  const cancelledAppt = "EXISTS (SELECT 1 FROM appointments ax WHERE ax.promoted_queue_id = q.id AND ax.status = 'cancelled'";
  const st = String(req.query.status || '');
  if (['waiting', 'in_progress', 'done'].includes(st)) { conditions.push('q.status = ?'); params.push(st); }
  else if (st === 'no_show') conditions.push("q.status = 'cancelled' AND NOT " + cancelledAppt + ')');
  else if (st === 'cancelled') conditions.push("q.status = 'cancelled' AND " + cancelledAppt + ')');
  else if (st === 'cancelled:client' || st === 'cancelled:salon') { conditions.push("q.status = 'cancelled' AND " + cancelledAppt + ' AND ax.cancelled_by = ?)'); params.push(st.slice(10)); }
  else if (st === 'cancelled:unknown') conditions.push("q.status = 'cancelled' AND " + cancelledAppt + " AND (ax.cancelled_by IS NULL OR ax.cancelled_by NOT IN ('client','salon')))");
  const whereClause = conditions.join(' AND ');

  // Annulés : les RDV annulés AVANT d'arriver (jamais passés dans la file) sont ajoutés à la liste, pour voir TOUS les
  // RDV annulés comme dans le Manque à gagner (dont le lien « 10 RDV » ouvre ce filtre, avec past_only=1 : heure passée).
  const withAppts = st === 'cancelled' || st.indexOf('cancelled:') === 0;
  // Filtre « Compte » : avec / sans compte client (rapprochement par email, sinon téléphone - lib/clientAccount).
  const accountFilter = ['with', 'without'].includes(req.query.account) ? req.query.account : '';
  const postFilter = withAppts || !!accountFilter;
  const accIdx = await clientAccount.loadSalonAccounts(req.salon.id);
  let apptItems = [];
  if (withAppts) {
    const settings = await getSettings(req.salon.id);
    const ac = ["a.salon_id = ?", "a.status = 'cancelled'", 'a.promoted_queue_id IS NULL'], ap = [req.salon.id];
    if (req.query.date_from) { ac.push('a.scheduled_at >= ?'); ap.push(req.query.date_from + ' 00:00:00'); }
    if (req.query.date_to) { ac.push('a.scheduled_at <= ?'); ap.push(req.query.date_to + ' 23:59:59'); }
    if (req.query.past_only === '1') { ac.push('a.scheduled_at <= ?'); ap.push(nowParisDatetimeString(settings.timezone)); }
    if (req.query.barber_id) { ac.push('a.barber_id = ?'); ap.push(req.query.barber_id); }
    if (st === 'cancelled:client' || st === 'cancelled:salon') { ac.push('a.cancelled_by = ?'); ap.push(st.slice(10)); }
    else if (st === 'cancelled:unknown') ac.push("(a.cancelled_by IS NULL OR a.cancelled_by NOT IN ('client','salon'))");
    const [ar] = await pool.query(
      `SELECT a.id, a.client_name, a.email, a.phone, a.barber_id, a.scheduled_at, a.cancelled_by, a.cancelled_by_name, s.name AS service_name,
              COALESCE(bsp.price_cents, s.price_cents) + COALESCE((SELECT SUM(COALESCE(bep.price_cents, e.price_cents)) FROM appointment_extras ae JOIN extras e ON e.id = ae.extra_id
                 LEFT JOIN barber_extra_prices bep ON bep.extra_id = e.id AND bep.barber_id = a.barber_id WHERE ae.appointment_id = a.id), 0) AS price_cents,
              (SELECT GROUP_CONCAT(e.name ORDER BY e.name SEPARATOR '\u0001') FROM appointment_extras ae JOIN extras e ON e.id = ae.extra_id WHERE ae.appointment_id = a.id) AS extras
       FROM appointments a JOIN services s ON s.id = a.service_id
       LEFT JOIN barber_service_prices bsp ON bsp.service_id = s.id AND bsp.barber_id = a.barber_id
       WHERE ${ac.join(' AND ')} ORDER BY a.scheduled_at DESC LIMIT 5000`, ap);
    apptItems = ar.map((a) => {
      const sch = String(a.scheduled_at).replace('T', ' ').slice(0, 19);
      return {
        id: a.id, from_appointment: true, client_name: a.client_name, email: a.email, phone: a.phone, barber_id: a.barber_id,
        service_name: a.service_name, extra_names: a.extras ? String(a.extras).split('\u0001') : [],
        status: 'cancelled', checkin_at: parisLocalToUtcDate(sch.slice(0, 10), sch.slice(11), settings.timezone).toISOString(),
        start_at: null, end_at: null, total_price_cents: Number(a.price_cents) || 0, note: '',
        cancel_kind: ['client', 'salon'].includes(a.cancelled_by) ? a.cancelled_by : 'unknown', cancelled_by_name: a.cancelled_by_name || null
      };
    });
  }

  const [[{ total: queueTotal }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM queue q WHERE ${whereClause}`,
    params
  );
  const total = queueTotal + apptItems.length;

  const [rows] = await pool.query(
    `SELECT q.*, s.name AS service_name,
            (SELECT a.cancelled_by FROM appointments a WHERE a.promoted_queue_id = q.id AND a.status = 'cancelled' LIMIT 1) AS appt_cancelled_by,
            (SELECT a.cancelled_by_name FROM appointments a WHERE a.promoted_queue_id = q.id AND a.status = 'cancelled' LIMIT 1) AS appt_cancelled_by_name,
            (SELECT COUNT(*) FROM appointments a WHERE a.promoted_queue_id = q.id AND a.status = 'cancelled') AS appt_cancelled
     FROM queue q LEFT JOIN services s ON s.id = q.service_id
     WHERE ${whereClause}
     ORDER BY q.checkin_at DESC, q.id DESC LIMIT ? OFFSET ?`,
    postFilter ? [...params, 5000, 0] : [...params, perPage, offset]
  );

  const ids = rows.map((r) => r.id);
  let extrasByQueue = {};
  if (ids.length) {
    const [links] = await pool.query(
      `SELECT qe.queue_id, e.name FROM queue_extras qe
       JOIN extras e ON e.id = qe.extra_id WHERE qe.queue_id IN (?)`,
      [ids]
    );
    links.forEach((l) => {
      (extrasByQueue[l.queue_id] = extrasByQueue[l.queue_id] || []).push(l.name);
    });
  }

  const [notes] = await pool.query('SELECT client_key, note FROM client_notes WHERE salon_id = ?', [req.salon.id]);
  const noteByKey = Object.fromEntries(notes.map((n) => [n.client_key, n.note]));

  let items = rows.map((r) => Object.assign({}, r, {
    position: r.queue_position,
    checkin_at: utcIso(r.checkin_at),
    start_at: utcIso(r.start_at),
    end_at: utcIso(r.end_at),
    extra_names: extrasByQueue[r.id] || [],
    note: noteByKey[clientKey(r)] || '',
    // Passage annulé : « absent » (pas venu, sans prévenir) ou annulé (RDV lié annulé) par le client / le salon / inconnu.
    cancel_kind: r.status !== 'cancelled' ? null : (Number(r.appt_cancelled) ? (['client', 'salon'].includes(r.appt_cancelled_by) ? r.appt_cancelled_by : 'unknown') : 'absent'),
    cancelled_by_name: r.appt_cancelled_by_name || null
  }));
  // Compte client de chaque ligne (pastille dans la liste, filtre « Compte »).
  items = items.concat(apptItems).map((it) => Object.assign(it, { account_kind: clientAccount.resolve(accIdx, { email: it.email, phone: it.phone, name: it.client_name }).kind }));
  let filteredTotal = null;
  if (postFilter) {
    if (accountFilter === 'with') items = items.filter((it) => it.account_kind === 'account' || it.account_kind === 'relative');
    if (accountFilter === 'without') items = items.filter((it) => it.account_kind === 'none' || it.account_kind === 'unknown');
    // Passages (+ RDV annulés avant d'arriver), du plus récent au plus ancien, puis la page demandée.
    items.sort((x, y) => String(y.checkin_at || '').localeCompare(String(x.checkin_at || '')));
    filteredTotal = items.length;
    items = items.slice(offset, offset + perPage);
  }
  const shownTotal = filteredTotal == null ? total : filteredTotal;
  // Remise accordée en caisse sur ces passages (badge dans la liste Clients).
  const disc = await discountsByQueueId(req.salon.id, items.map((it) => it.id));
  items.forEach((it) => { if (disc[it.id]) it.discount = disc[it.id]; });
  res.json({
    ok: true,
    items,
    total: shownTotal,
    page,
    per_page: perPage,
    total_pages: Math.max(1, Math.ceil(shownTotal / perPage))
  });
}));

// --- Coiffeur : suppression définitive (nettoyage de données test) ------
router.delete('/:id', requireAdmin, wrap(async (req, res) => {
  const [[before]] = await pool.query('SELECT client_name FROM queue WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);

  // La vente correspondante (si le client a ete encaisse) doit
  // disparaitre en meme temps - sinon le Dashboard (CA calcule depuis
  // queue) et la Caisse/les tickets Z (CA calcule depuis sales)
  // divergent silencieusement. Mais si cette vente appartient DEJA a
  // une cloture passee (ticket Z deja imprime, figE), on refuse : les
  // chiffres d'une periode cloturee ne doivent plus jamais changer
  // retroactivement (conformite legale des logiciels de caisse).
  const sale = await saleForPassage(pool, req.salon.id, req.params.id);
  // Ticket groupé (une vente pour plusieurs personnes) : supprimer une seule fiche effacerait la vente des autres.
  if (sale && (sale.queue_id !== req.params.id || await passageCountOfSale(pool, sale.id) > 1)) {
    return res.status(409).json({ error: 'Impossible de supprimer : ce passage a été réglé dans un ticket groupé (une seule vente pour plusieurs personnes).' });
  }
  if (sale) {
    const [[closedPeriod]] = await pool.query(
      'SELECT id FROM cash_closings WHERE salon_id = ? AND period_end > ? LIMIT 1',
      [req.salon.id, sale.created_at]
    );
    if (closedPeriod) {
      return res.status(409).json({
        error: 'Impossible de supprimer : la vente correspondante appartient déjà à une clôture de caisse passée (ticket Z imprimé). Les chiffres d\'une période clôturée ne peuvent plus être modifiés.'
      });
    }
  }

  await pool.query('DELETE FROM queue WHERE id = ? AND salon_id = ?', [req.params.id, req.salon.id]);
  if (sale) {
    await pool.query('DELETE FROM sales WHERE id = ? AND salon_id = ?', [sale.id, req.salon.id]);
  }
  await recompute(req.salon.id);
  if (before) {
    logActivity(req.salon.id, 'client_delete', 'Fiche client "' + before.client_name + '" supprimée définitivement' +
      (sale ? ' (vente associée de ' + (sale.total_price_cents / 100).toFixed(2) + ' € également annulée)' : ''));
  }
  res.json({ ok: true, deleted: true });
}));

// Note sur un client (préférences, habitudes...), pour la retrouver la
// prochaine fois qu'il revient. Un coiffeur connecté par PIN ne peut
// noter que son propre client en cours.
router.put('/:id/note', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT client_name, email, phone, barber_id FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });
  if (req.actingBarberId && row.barber_id && row.barber_id !== req.actingBarberId) {
    return res.status(403).json({ error: "Ce n'est pas votre client." });
  }

  const key = clientKey(row);
  if (!key) return res.status(400).json({ error: 'Impossible de rattacher une note à ce client' });

  const note = String(req.body.note || '').trim();
  if (note) {
    await pool.query(
      `INSERT INTO client_notes (id, salon_id, client_key, note) VALUES (UUID(), ?, ?, ?)
       ON DUPLICATE KEY UPDATE note = VALUES(note), updated_at = NOW()`,
      [req.salon.id, key, note]
    );
  } else {
    await pool.query('DELETE FROM client_notes WHERE salon_id = ? AND client_key = ?', [req.salon.id, key]);
  }

  res.json({ ok: true });
}));

/** Passage annulé : « absent » (pas venu, sans prévenir ni annuler) ou annulé par le client / le salon (avec le nom) / inconnu. */
function passageCancelInfo(r) {
  if (r.status !== 'cancelled') return { cancel_kind: null, cancelled_by_name: null };
  if (r.appt_status !== 'cancelled') return { cancel_kind: 'absent', cancelled_by_name: null };
  return { cancel_kind: ['client', 'salon'].includes(r.appt_cancelled_by) ? r.appt_cancelled_by : 'unknown', cancelled_by_name: r.appt_cancelled_by_name || null };
}

/**
 * Tous les passages d'un même client (peu importe le statut), retrouvé
 * par sa clé de rapprochement — combien de fois il est venu, quand,
 * pour quelle prestation.
 */
router.get('/:id/client-history', requireAdminOrBarber, wrap(async (req, res) => {
  const [[row]] = await pool.query(
    'SELECT client_name, email, phone FROM queue WHERE id = ? AND salon_id = ?',
    [req.params.id, req.salon.id]
  );
  if (!row) return res.status(404).json({ error: 'Client introuvable' });

  const key = clientKey(row);
  if (!key) return res.json({ ok: true, items: [] });

  // Un salon reste indépendant des autres de la même enseigne (même
  // principe que la fidélité/les comptes client) - historique limité
  // à CE salon uniquement, plus toute l'enseigne. La source (RDV en
  // ligne ou passage sans-RDV) vient de la ligne appointments liée à
  // ce passage, si elle existe (toujours créée automatiquement,
  // qu'il s'agisse d'un vrai RDV ou d'un check-in kiosk).
  const [allRows] = await pool.query(
    `SELECT q.id, q.client_name, q.email, q.phone, q.status, q.checkin_at, q.start_at, q.end_at,
            q.total_price_cents, s.name AS service_name, a.source AS source,
            a.status AS appt_status, a.cancelled_by AS appt_cancelled_by, a.cancelled_by_name AS appt_cancelled_by_name
     FROM queue q
     LEFT JOIN services s ON s.id = q.service_id
     LEFT JOIN appointments a ON a.promoted_queue_id = q.id
     WHERE q.salon_id = ?
     ORDER BY q.checkin_at DESC LIMIT 1000`,
    [req.salon.id]
  );

  const items = allRows
    .filter((r) => clientKey(r) === key)
    .map((r) => Object.assign({}, r, {
      checkin_at: utcIso(r.checkin_at),
      start_at: utcIso(r.start_at),
      end_at: utcIso(r.end_at),
      ...passageCancelInfo(r)
    }));

  // Remise accordée en caisse sur ce passage (prix barré + badge dans l'historique des tiroirs).
  const disc = await discountsByQueueId(req.salon.id, items.map((it) => it.id));
  items.forEach((it) => { if (disc[it.id]) it.discount = disc[it.id]; });
  res.json({ ok: true, items });
}));

/**
 * Meme historique, mais a partir du nom/email/telephone directement -
 * utilise pour un RDV pas encore promu en file (RDV futur), qui n'a
 * donc pas encore d'entree de file existante a interroger.
 */
/**
 * Le client du tiroir a-t-il un compte client dans ce salon ? (par email, sinon téléphone ; proche d'un compte ;
 * « unknown » sans email ni téléphone) - voir lib/clientAccount.
 */
router.get('/client-account', requireAdminOrBarber, wrap(async (req, res) => {
  const r = await clientAccount.accountForContact(req.salon.id, { email: req.query.email, phone: req.query.phone, name: req.query.name });
  res.json(Object.assign({ ok: true }, r));
}));

router.get('/client-history-by-contact', requireAdminOrBarber, wrap(async (req, res) => {
  const key = clientKey({ email: req.query.email, phone: req.query.phone, client_name: req.query.name });
  if (!key) return res.json({ ok: true, items: [] });

  const [allRows] = await pool.query(
    `SELECT q.id, q.client_name, q.email, q.phone, q.status, q.checkin_at, q.start_at, q.end_at,
            q.total_price_cents, s.name AS service_name, a.source AS source,
            a.status AS appt_status, a.cancelled_by AS appt_cancelled_by, a.cancelled_by_name AS appt_cancelled_by_name
     FROM queue q
     LEFT JOIN services s ON s.id = q.service_id
     LEFT JOIN appointments a ON a.promoted_queue_id = q.id
     WHERE q.salon_id = ?
     ORDER BY q.checkin_at DESC LIMIT 1000`,
    [req.salon.id]
  );

  const items = allRows
    .filter((r) => clientKey(r) === key)
    .map((r) => Object.assign({}, r, {
      checkin_at: utcIso(r.checkin_at),
      start_at: utcIso(r.start_at),
      end_at: utcIso(r.end_at),
      ...passageCancelInfo(r)
    }));

  // Remise accordée en caisse sur ce passage (prix barré + badge dans l'historique des tiroirs).
  const disc = await discountsByQueueId(req.salon.id, items.map((it) => it.id));
  items.forEach((it) => { if (disc[it.id]) it.discount = disc[it.id]; });
  res.json({ ok: true, items });
}));

/**
 * Autocomplétion "client connu" pour l'ajout manuel d'un RDV (admin
 * ou coiffeur) - dès 3 caractères tapés, propose les clients dont le
 * nom correspond déjà, avec leur email/téléphone pré-remplis
 * automatiquement au clic. Combine l'historique de passages (queue)
 * ET les RDV déjà pris (appointments), dédupliqué par clientKey
 * (email > téléphone > nom), le plus récent d'abord.
 */
router.get('/clients-search', requireAdminOrBarber, wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 3) return res.json({ ok: true, items: [] });
  const like = '%' + q + '%';
  // Recherche aussi par email ou téléphone (chiffres seuls : « 06 12 » retrouve 0612…).
  const digits = q.replace(/\D/g, '');
  const phoneLike = digits.length >= 3 ? '%' + digits + '%' : null;
  const phoneSql = (col) => (phoneLike ? ` OR REPLACE(REPLACE(REPLACE(${col}, ' ', ''), '.', ''), '-', '') LIKE ?` : '');
  const params = (extra) => [req.salon.id, like, like].concat(phoneLike ? [phoneLike] : []).concat(extra || []);

  const [fromQueue] = await pool.query(
    'SELECT client_name, email, phone, checkin_at AS ref_at FROM queue WHERE salon_id = ? AND (client_name LIKE ? OR email LIKE ?' + phoneSql('phone') + ') ORDER BY checkin_at DESC LIMIT 20',
    params()
  );
  const [fromAppointments] = await pool.query(
    'SELECT client_name, email, phone, created_at AS ref_at FROM appointments WHERE salon_id = ? AND (client_name LIKE ? OR email LIKE ?' + phoneSql('phone') + ') ORDER BY created_at DESC LIMIT 20',
    params()
  );
  // Comptes clients (espace client) : prioritaires, avec leurs proches (enfants…) pour la réservation à plusieurs.
  const [accounts] = await pool.query(
    'SELECT id, name AS client_name, email, phone, created_at AS ref_at FROM clients WHERE salon_id = ? AND (name LIKE ? OR email LIKE ?' + phoneSql('phone') + ') ORDER BY created_at DESC LIMIT 10',
    params()
  );
  const relativesByClient = {};
  if (accounts.length) {
    const [rels] = await pool.query('SELECT id, client_id, name FROM client_relatives WHERE client_id IN (?) ORDER BY created_at ASC', [accounts.map((a) => a.id)]);
    rels.forEach((r) => { (relativesByClient[r.client_id] = relativesByClient[r.client_id] || []).push({ id: r.id, name: r.name }); });
  }

  const byKey = {};
  [...fromQueue, ...fromAppointments].forEach((r) => {
    const key = clientKey(r);
    if (!key) return;
    const existing = byKey[key];
    if (!existing || new Date(r.ref_at) > new Date(existing.ref_at)) byKey[key] = r;
  });
  accounts.forEach((a) => {
    const key = clientKey(a);
    if (!key) return;
    const prev = byKey[key];
    byKey[key] = Object.assign({}, a, {
      ref_at: prev && new Date(prev.ref_at) > new Date(a.ref_at) ? prev.ref_at : a.ref_at,
      phone: a.phone || (prev && prev.phone) || '',
      account_id: a.id
    });
  });

  const items = Object.values(byKey)
    .sort((a, b) => (b.account_id ? 1 : 0) - (a.account_id ? 1 : 0) || new Date(b.ref_at) - new Date(a.ref_at))
    .slice(0, 8)
    .map((r) => ({
      name: r.client_name, email: r.email || '', phone: r.phone || '',
      account_id: r.account_id || null,
      relatives: r.account_id ? (relativesByClient[r.account_id] || []) : []
    }));

  res.json({ ok: true, items });
}));

/** Proches (enfants…) enregistrés dans le compte d'un client de CE salon - réservation à plusieurs côté salon. */
async function salonClientAccount(req, res) {
  const [[c]] = await pool.query('SELECT id FROM clients WHERE id = ? AND salon_id = ?', [String(req.params.id || ''), req.salon.id]);
  if (!c) { res.status(404).json({ error: 'Compte client introuvable' }); return null; }
  return c;
}
router.get('/client-accounts/:id/relatives', requireAdminOrBarber, wrap(async (req, res) => {
  const c = await salonClientAccount(req, res); if (!c) return;
  const [rows] = await pool.query('SELECT id, name FROM client_relatives WHERE client_id = ? ORDER BY created_at ASC', [c.id]);
  res.json({ ok: true, relatives: rows });
}));
/** Le salon ajoute un proche au compte du client (case « Enregistrer dans ses proches ») : visible ensuite dans son espace client. */
router.post('/client-accounts/:id/relatives', requireAdminOrBarber, wrap(async (req, res) => {
  const c = await salonClientAccount(req, res); if (!c) return;
  const name = String((req.body && req.body.name) || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!name) return res.status(400).json({ error: 'Le prénom est requis' });
  const [[same]] = await pool.query('SELECT id, name FROM client_relatives WHERE client_id = ? AND LOWER(name) = LOWER(?)', [c.id, name]);
  if (same) return res.json({ ok: true, item: same, existing: true });
  const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM client_relatives WHERE client_id = ?', [c.id]);
  if (count.n >= 12) return res.status(400).json({ error: 'Maximum 12 proches enregistrés.' });
  const id = crypto.randomUUID();
  await pool.query('INSERT INTO client_relatives (id, client_id, name) VALUES (?, ?, ?)', [id, c.id, name]);
  const [[acc]] = await pool.query('SELECT name FROM clients WHERE id = ?', [c.id]);
  logActivity(req.salon.id, 'client_relative_add', 'Proche "' + name + '" ajouté au compte de ' + (acc ? acc.name : 'un client'));
  res.json({ ok: true, item: { id, name } });
}));

module.exports = router;

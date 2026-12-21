const { pool, utcIso, getOwnerSettings, getSettings } = require('../db');
// Meme calcul d'attente que la borne (fichier partage avec le navigateur).
const QueueSim = require('../../public/queue-sim.js');

// Clé de rapprochement d'un client : email en priorité, sinon téléphone,
// sinon nom — il n'existe pas de fiche client dédiée dans ce modèle,
// donc on rapproche du mieux possible sur ce qui a été saisi au check-in.
function clientKey(row) {
  return String(row.email || row.phone || row.client_name || '').trim().toLowerCase();
}

/**
 * +1 point de fidélité pour ce client, cumulé au niveau du SALON (pas
 * de toute l'enseigne) - un client qui va dans un autre salon de la
 * même enseigne y suit son propre parcours, sans lien avec cet
 * historique-ci. Tous les 10 points, une récompense s'ajoute
 * (utilisable à partir du PROCHAIN passage, pas celui-ci). Appelée à
 * chaque fois qu'un passage est réellement payé (paiement normal ou
 * cadeau utilisé) — jamais pour une simple vente de comptoir sans lien
 * avec un passage.
 *
 * IMPORTANT : ne fait RIEN tant que le client n'a pas explicitement
 * activé sa carte (activated_at) — le coiffeur doit lui avoir demandé
 * son accord au préalable. Un client jamais activé n'accumule jamais
 * le moindre point, même s'il revient plusieurs fois.
 */
async function earnLoyaltyPoint(salonId, row, items) {
  const key = clientKey(row);
  if (!key) return;

  const [[existing]] = await pool.query(
    'SELECT id, points, rewards_available, activated_at FROM loyalty_accounts WHERE salon_id = ? AND client_key = ?',
    [salonId, key]
  );
  if (!existing || !existing.activated_at) return;

  // Plusieurs cartes : +1 point sur chaque carte activée et publiée dont un article coché est sur le ticket
  // (items = lignes du ticket de CE client ; voir loyaltyCards.js).
  await require('./loyaltyCards').earnPoints(salonId, row, items);
}

/**
 * Charge la file d'UN salon pour les statuts demandés (par défaut :
 * attente + en cours) avec leur prestation, leurs suppléments, la durée
 * totale et le prix total. `onlyUnpaid` restreint aux entrées pas
 * encore encaissées (utilisé pour la liste "en attente d'encaissement"
 * de la caisse, sur les entrées 'done').
 */
async function loadQueue(salonId, statuses, onlyUnpaid, opts) {
  opts = opts || {};
  statuses = statuses || ['waiting', 'in_progress'];
  const statusPlaceholders = statuses.map(() => '?').join(',');
  const [[rows], [services], [extras], [notes], [svcPrices], [extPrices], [gifts], [loyaltyRows], [allProducts]] = await Promise.all([
    // 'pending' : pas encore encaissé, OU réglé d'avance avec un éventuel reste à payer pas encore traité.
    // Écrit en deux branches indexées (UNION) : avec un « OU », la base relisait TOUT l'historique des passages
    // terminés du salon à chaque appel de la caisse (toutes les 2,5 s) - même résultat, sans ce coût.
    onlyUnpaid === 'pending'
      ? pool.query(
        `SELECT * FROM queue WHERE salon_id = ? AND status IN (${statusPlaceholders}) AND paid_at IS NULL
         UNION
         SELECT * FROM queue WHERE salon_id = ? AND status IN (${statusPlaceholders}) AND prepaid_at IS NOT NULL AND balance_paid_at IS NULL
         ORDER BY checkin_at`,
        [salonId, ...statuses, salonId, ...statuses]
      )
      : pool.query(
        `SELECT * FROM queue WHERE salon_id = ? AND status IN (${statusPlaceholders})` +
        (onlyUnpaid ? ' AND paid_at IS NULL' : '') +
        // Terminés récents seulement (frise de l'agenda : clients sans RDV du JOUR) - sinon tout l'historique.
        (opts.doneSinceHours ? " AND (status <> 'done' OR COALESCE(start_at, checkin_at) >= NOW() - INTERVAL ? HOUR)" : '') +
        ' ORDER BY checkin_at',
        opts.doneSinceHours ? [salonId, ...statuses, opts.doneSinceHours] : [salonId, ...statuses]
      ),
    pool.query('SELECT * FROM services WHERE salon_id = ?', [salonId]),
    pool.query('SELECT * FROM extras WHERE salon_id = ?', [salonId]),
    pool.query('SELECT client_key, note FROM client_notes WHERE salon_id = ?', [salonId]),
    pool.query(
      `SELECT bsp.barber_id, bsp.service_id, bsp.price_cents, bsp.duration_min FROM barber_service_prices bsp
       JOIN barbers b ON b.id = bsp.barber_id WHERE b.salon_id = ?`,
      [salonId]
    ),
    pool.query(
      `SELECT bep.barber_id, bep.extra_id, bep.price_cents, bep.duration_min FROM barber_extra_prices bep
       JOIN barbers b ON b.id = bep.barber_id WHERE b.salon_id = ?`,
      [salonId]
    ),
    pool.query('SELECT * FROM gift_cards WHERE salon_id = ? AND used_at IS NULL', [salonId]),
    pool.query('SELECT client_key, rewards_available FROM loyalty_accounts WHERE salon_id = ? AND rewards_available > 0', [salonId]),
    pool.query('SELECT * FROM products WHERE salon_id = ?', [salonId])
  ]);

  // Suppléments et produits choisis d'avance : seulement ceux des passages chargés ici. Avant, la requête lisait
  // ceux de TOUT l'historique du salon à chaque appel (des dizaines de milliers de lignes avec le temps).
  // Produits choisis d'avance a la reservation (ex: une boisson) - a ne pas confondre avec queue_extras : jamais
  // d'impact sur la duree ni le prix "total_..." de la prestation, juste une liste a part (q.products).
  let links = [], prodLinks = [];
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    [[links], [prodLinks]] = await Promise.all([
      pool.query('SELECT * FROM queue_extras WHERE queue_id IN (?)', [ids]),
      pool.query('SELECT * FROM queue_products WHERE queue_id IN (?)', [ids])
    ]);
  }
  const linksByQueue = {}, prodLinksByQueue = {};
  links.forEach((l) => { (linksByQueue[l.queue_id] = linksByQueue[l.queue_id] || []).push(l); });
  prodLinks.forEach((l) => { (prodLinksByQueue[l.queue_id] = prodLinksByQueue[l.queue_id] || []).push(l); });

  const svcById = Object.fromEntries(services.map((s) => [s.id, s]));
  const extById = Object.fromEntries(extras.map((e) => [e.id, e]));
  const noteByKey = Object.fromEntries(notes.map((n) => [n.client_key, n.note]));
  const productById = Object.fromEntries(allProducts.map((p) => [p.id, p]));

  // Rapprochement cadeau/fidélité — disponible pour QUI QUE CE SOIT qui
  // regarde ce client (Mon poste, dashboard, caisse), pas seulement au
  // moment de payer.
  const giftByKey = {};
  gifts.forEach((g) => {
    const gKey = clientKey({ email: g.recipient_email, phone: g.recipient_phone, client_name: g.recipient_name });
    if (gKey) {
      let giftItems = [];
      try { giftItems = JSON.parse(g.items_json || '[]'); } catch (e) { giftItems = []; }
      giftByKey[gKey] = { id: g.id, amount_cents: g.amount_cents, items: giftItems };
    }
  });
  const loyaltyByKey = Object.fromEntries(loyaltyRows.map((l) => [l.client_key, l.rewards_available]));

  // Prix/durée personnalisés par coiffeur (remplacent le tarif par défaut
  // du catalogue quand définis) — clé "barberId:itemId" pour un accès direct.
  const svcOverrideByKey = Object.fromEntries(svcPrices.map((p) => [p.barber_id + ':' + p.service_id, p]));
  const extOverrideByKey = Object.fromEntries(extPrices.map((p) => [p.barber_id + ':' + p.extra_id, p]));

  return rows.map((r) => {
    const rawChosen = (linksByQueue[r.id] || [])
      .map((l) => extById[l.extra_id])
      .filter(Boolean);

    const service = svcById[r.service_id] || { name: 'Prestation', duration_min: 30, price_cents: 0 };
    const svcOverride = r.barber_id ? svcOverrideByKey[r.barber_id + ':' + service.id] : null;
    const svcPrice = (svcOverride && svcOverride.price_cents !== null) ? svcOverride.price_cents : service.price_cents;
    const svcDuration = (svcOverride && svcOverride.duration_min !== null) ? svcOverride.duration_min : service.duration_min;
    const effectiveService = Object.assign({}, service, { price_cents: svcPrice, duration_min: svcDuration });

    const chosen = rawChosen.map((e) => {
      const extOverride = r.barber_id ? extOverrideByKey[r.barber_id + ':' + e.id] : null;
      const extPrice = (extOverride && extOverride.price_cents !== null) ? extOverride.price_cents : e.price_cents;
      const extDuration = (extOverride && extOverride.duration_min !== null) ? extOverride.duration_min : e.duration_min;
      return Object.assign({}, e, { price_cents: extPrice, duration_min: extDuration });
    });

    const duration = svcDuration + chosen.reduce((a, e) => a + e.duration_min, 0);
    const price = svcPrice + chosen.reduce((a, e) => a + e.price_cents, 0);
    const key = clientKey(r);

    // Produits choisis d'avance a la reservation - jamais ajoutes a
    // "duration"/"price" ci-dessus (acheter une boisson n'allonge pas la
    // coupe) : juste une liste a part, a proposer au barbier au moment
    // d'encaisser (voir usePendingForTicket cote caisse.html).
    const products = (prodLinksByQueue[r.id] || [])
      .map((l) => {
        const p = productById[l.product_id];
        return p ? Object.assign({}, p, { quantity: l.quantity }) : null;
      })
      .filter(Boolean);

    const out = Object.assign({}, r, {
      position: r.queue_position,
      checkin_at: utcIso(r.checkin_at),
      start_at: utcIso(r.start_at),
      end_at: utcIso(r.end_at),
      service: effectiveService,
      extras: chosen,
      products: products,
      total_duration_min: duration,
      total_price_cents: price,
      note: (key && noteByKey[key]) || ''
    });
    // Valeurs ENREGISTRÉES en base (avant recalcul), pour que recompute n'écrive que ce qui a changé.
    // Non énumérable : n'apparaît jamais dans les réponses de l'API.
    Object.defineProperty(out, '_stored', { value: { position: r.queue_position, wait: r.estimated_wait_min, duration: r.total_duration_min, price: r.total_price_cents }, enumerable: false });
    return out;
  });
}

/**
 * Nombre de coiffeurs réellement en poste maintenant pour CE salon,
 * d'après leurs horaires. Sans horaire, tous les coiffeurs actifs comptent.
 */
async function dutyBarbers(salonId) {
  // Heure de salon (réglable, Europe/Paris par défaut), jamais l'heure du
  // serveur (UTC) - une simple `new Date()` décalerait la fenêtre "en
  // poste" de 1 à 2h selon le fuseau et la saison, tout au long de la
  // journée (pas seulement la nuit).
  const settings = await getSettings(salonId);
  const tz = settings.timezone || 'Europe/Paris';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  const todayStr = `${g('year')}-${g('month')}-${g('day')}`;
  const weekday = new Date(`${todayStr}T00:00:00Z`).getUTCDay();
  const hhmm = `${g('hour')}:${g('minute')}:${g('second')}`;

  const [[barbers], [schedules], [leaves], [walkinDays], [breaks]] = await Promise.all([
    pool.query('SELECT id, kiosk_hidden FROM barbers WHERE salon_id = ? AND active = 1', [salonId]),
    pool.query(
      `SELECT bs.* FROM barber_schedules bs
       JOIN barbers b ON b.id = bs.barber_id
       WHERE b.salon_id = ? AND bs.active = 1`,
      [salonId]
    ),
    pool.query(
      `SELECT bl.barber_id FROM barber_leaves bl
       JOIN barbers b ON b.id = bl.barber_id
       WHERE b.salon_id = ? AND ? BETWEEN bl.start_date AND bl.end_date`,
      [salonId, todayStr]
    ),
    pool.query(
      `SELECT w.barber_id FROM barber_walkin_days w
       JOIN barbers b ON b.id = w.barber_id
       WHERE b.salon_id = ? AND ? BETWEEN w.start_date AND w.end_date`,
      [salonId, todayStr]
    ),
    pool.query(
      `SELECT br.barber_id, br.end_time FROM barber_breaks br
       JOIN barbers b ON b.id = br.barber_id
       WHERE b.salon_id = ? AND br.weekday = ? AND br.active = 1 AND br.start_time <= ? AND ? < br.end_time`,
      [salonId, weekday, hhmm, hhmm]
    )
  ]);
  const walkinDay = new Set(walkinDays.map((w) => w.barber_id));
  // En pause maintenant : libre a la fin de la pause (minutes).
  const toMin = (t) => { const p = String(t).split(':').map(Number); return p[0] * 60 + p[1] + (p[2] || 0) / 60; };
  const nowMin = toMin(hhmm);
  const breakLeft = {};
  breaks.forEach((br) => { breakLeft[br.barber_id] = Math.max(breakLeft[br.barber_id] || 0, toMin(br.end_time) - nowMin); });
  const tag = (list) => list.map((b) => ({ id: b.id, walkin: !b.kiosk_hidden || walkinDay.has(b.id), freeInMin: breakLeft[b.id] || 0 }));

  const onLeaveIds = new Set(leaves.map((l) => l.barber_id));
  const available = barbers.filter((b) => !onLeaveIds.has(b.id));

  if (available.length === 0) return [];
  if (schedules.length === 0) return tag(available);

  const onDuty = available.filter((b) =>
    schedules.some((s) =>
      s.barber_id === b.id && s.weekday === weekday && s.start_time <= hhmm && hhmm < s.end_time
    )
  );

  return tag(onDuty);
}

/** Nombre de coiffeurs en poste maintenant (au moins 1). */
async function activeBarberCount(salonId) {
  return Math.max((await dutyBarbers(salonId)).length, 1);
}

/**
 * Recalcule position et temps d'attente estimé pour toute la file d'UN
 * salon. Répartit les clients sur la voie (coiffeur) qui se libère le
 * plus tôt.
 */
const LOCK_ERRORS = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
async function recompute(salonId) {
  const rows = await loadQueue(salonId);
  const duty = await dutyBarbers(salonId);
  const now = Date.now();

  // Temps d'attente : calcul partage avec la borne (public/queue-sim.js) - une voie par coiffeur, coiffeur choisi
  // respecte, « Premier disponible » sur les coiffeurs sans RDV, RDV a venir gardes a leur heure, pauses en cours.
  const sim = QueueSim.simulate({ now, barbers: duty, entries: rows });

  const waiting = rows.filter((r) => r.status === 'waiting');
  const active = rows.filter((r) => r.status === 'in_progress');
  const updates = [];

  waiting.forEach((r, idx) => {
    updates.push({
      id: r.id,
      position: idx + 1,
      estimated_wait_min: sim.waits[r.id] || 0,
      total_duration_min: r.total_duration_min,
      total_price_cents: r.total_price_cents
    });
  });

  // Les coupes en cours n'ont pas de position, mais leur durée/prix totaux
  // (prestation + suppléments ajoutés en route) doivent aussi être persistés,
  // sinon les stats du jour et le prix affiché au dashboard restent à zéro.
  active.forEach((r) => {
    updates.push({
      id: r.id,
      position: null,
      estimated_wait_min: null,
      total_duration_min: r.total_duration_min,
      total_price_cents: r.total_price_cents
    });
  });

  // N'écrire que les passages dont une valeur a changé. Avant : une écriture par client à CHAQUE lecture de la
  // file (toutes les 4 s par écran), même quand rien n'avait bougé.
  const storedById = Object.fromEntries(rows.map((r) => [r.id, r._stored]));
  const same = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b));
  const changed = updates.filter((u) => {
    const st = storedById[u.id];
    return !st || !same(st.position, u.position) || !same(st.wait, u.estimated_wait_min) ||
      !same(st.duration, u.total_duration_min) || !same(st.price, u.total_price_cents);
  });
  for (const u of changed) {
    // Ces valeurs sont recalculées à chaque lecture : un blocage avec une autre écriture au même instant
    // (deadlock / attente de verrou, ex. un encaissement) ne doit jamais faire échouer l'écran. On réessaie une
    // fois 50 ms plus tard, sinon on passe : la lecture suivante (4 s) réécrira la valeur.
    const params = [u.position, u.estimated_wait_min, u.total_duration_min, u.total_price_cents, u.id, salonId];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await pool.query(
          `UPDATE queue SET queue_position = ?, estimated_wait_min = ?,
           total_duration_min = ?, total_price_cents = ? WHERE id = ? AND salon_id = ?`,
          params
        );
        break;
      } catch (err) {
        if (!LOCK_ERRORS.has(err && err.code)) throw err;
        if (attempt === 0) { await new Promise((r) => setTimeout(r, 50)); continue; }
        console.warn('[recompute] écriture de la file ignorée (verrou) :', err.code, u.id);
      }
    }
  }

  return updates;
}

module.exports = { loadQueue, recompute, activeBarberCount, dutyBarbers, clientKey, earnLoyaltyPoint };

const express = require('express');
const crypto = require('crypto');
const { pool, utcIso, getSettings, getCaisseLock, caisseDayStartUtc } = require('../db');
const { getVatRates, rateForItem, TABLES: VAT_TABLES } = require('../lib/vat');
const { clientKey, earnLoyaltyPoint } = require('../lib/queueMath');
const { contactError } = require('../lib/contact');
const { sendGiftConfirmation, sendGiftUsed, sendGiftTopUp, sendGiftCode, mailReady } = require('../lib/mailer');
const GC = require('../lib/giftCards');
const giftScan = require('../lib/giftScan');
const { compteLink } = require('../lib/safeUrl');
const requireAdmin = require('../middleware/auth');
const requireAdminOrBarber = require('../middleware/barberAuth');
const { wrap } = require('../lib/wrap');
const { isBlocked, recordFailure, recordSuccess } = require('../middleware/rateLimiter');
const { verifyOwnerPassword } = require('../middleware/auth');
const { encryptSecret, decryptSecret } = require('../lib/secretBox');
const { withCashLock, HttpError } = require('../lib/cashLock');

const router = express.Router();

// 'cadeau' : ticket entièrement payé avec une carte cadeau (rien à encaisser).
const PAYMENT_METHODS = ['especes', 'cb', 'autre', 'partage', 'cadeau'];

/**
 * Enregistre une vente en caisse — indépendante de la file d'attente,
 * pour les prestations réglées directement au comptoir et les produits
 * vendus à emporter (boissons, cosmétiques...). Accessible aux coiffeurs
 * connectés par PIN (n'importe qui de service peut encaisser), pas
 * seulement l'admin.
 *
 * Tout ce qui touche à la base (verrou de caisse, client marqué payé,
 * numéro de ticket, lignes, stock, cadeau) se fait dans UNE transaction
 * sous un verrou par salon (lib/cashLock.js) : soit la vente est entièrement
 * enregistrée, soit rien ne bouge - par exemple un client n'est plus jamais
 * marqué "encaissé" alors que la vente est refusée juste après (stock
 * insuffisant...). Le même verrou empêche qu'une clôture de caisse calcule
 * ses totaux pendant qu'une vente s'enregistre, et rend le numéro de ticket
 * unique (deux ventes simultanées obtenaient le même).
 *
 * `client_request_id` (UUID généré par la caisse pour CETTE tentative
 * d'encaissement) rend l'appel rejouable sans risque : la même demande
 * renvoyée deux fois (réseau coupé après l'enregistrement, double envoi,
 * nouvel essai après une carte débitée) retourne la vente déjà créée au lieu
 * d'en créer une seconde.
 */
const ITEM_TYPES = ['service', 'extra', 'product'];
const MAX_QTY = 999;
const MAX_UNIT_PRICE_CENTS = 10_000_000; // 100 000 €

/**
 * Remise au-delà du plafond du salon : l'admin tape son mot de passe UNE fois dans la fenêtre « Remise » de la
 * caisse ; on lui rend un jeton de validation chiffré (salon + expiration 4 h) que la vente renvoie. Le mot de
 * passe n'est ainsi jamais gardé par la caisse (ni rejoué, ni stocké pour un réessai après paiement carte).
 */
const DISCOUNT_APPROVAL_TTL_MS = 4 * 60 * 60 * 1000;
function discountApprovalValid(token, salonId) {
  if (typeof token !== 'string' || !token.startsWith('enc:v1:') || token.length > 600) return false;
  try {
    const t = JSON.parse(decryptSecret(token));
    return t && t.k === 'discount' && t.s === salonId && Number(t.e) > Date.now();
  } catch (e) { return false; }
}
router.post('/discount-approval', requireAdminOrBarber, wrap(async (req, res) => {
  const pw = typeof req.body.password === 'string' ? req.body.password : '';
  const rlKey = 'discount-admin:' + req.salon.owner_id + ':' + (req.ip || 'unknown');
  const blockedFor = isBlocked(rlKey);
  if (blockedFor) { res.set('Retry-After', String(blockedFor)); return res.status(429).json({ error: 'Trop de tentatives, réessayez plus tard.' }); }
  const ok = pw && await verifyOwnerPassword(req.salon, pw);
  if (!ok) {
    recordFailure(rlKey);
    return res.status(403).json({ error: 'Mot de passe admin incorrect.' });
  }
  recordSuccess(rlKey);
  res.json({ ok: true, token: encryptSecret(JSON.stringify({ k: 'discount', s: req.salon.id, e: Date.now() + DISCOUNT_APPROVAL_TTL_MS })) });
}));

router.post('/', requireAdminOrBarber, wrap(async (req, res) => {
  const { payment_method, items, queue_id, gift, loyalty_redeem } = req.body;
  // Encaissement groupé : passages réglés EN PLUS de celui du payeur (groupe de RDV, client qui paie pour un autre).
  const groupIds = Array.isArray(req.body.group_queue_ids)
    ? [...new Set(req.body.group_queue_ids.filter((x) => typeof x === 'string' && x && x !== queue_id).map((x) => x.slice(0, 36)))]
    : [];
  // CB validée à la main (la caisse n'a pas eu la réponse du terminal, le coiffeur a vérifié sur le TPE) : tracé.
  let cardManualBy = null;
  if (req.body.card_manual === true && ['cb', 'partage'].includes(req.body.payment_method)) {
    if (req.barberId) { const [[mb]] = await pool.query('SELECT name FROM barbers WHERE id = ?', [req.barberId]); cardManualBy = mb ? mb.name : 'un coiffeur'; }
    else cardManualBy = "l'admin";
  }
  const clientRequestId = (typeof req.body.client_request_id === 'string' && /^[0-9a-fA-F-]{16,64}$/.test(req.body.client_request_id))
    ? req.body.client_request_id : null;

  // ---- Validations qui ne demandent aucun accès à la base ----
  if (!PAYMENT_METHODS.includes(payment_method)) {
    return res.status(400).json({ error: 'Moyen de paiement invalide' });
  }
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'Le ticket est vide' });
  }
  if (items.length > 100) {
    return res.status(400).json({ error: 'Ticket trop long (100 lignes maximum)' });
  }
  if (groupIds.length) {
    if (!queue_id) return res.status(400).json({ error: 'Encaissement groupé : le client qui paie est requis.' });
    if (req.body.balance || gift) return res.status(400).json({ error: 'Encaissement groupé impossible pour un reste à payer ou un cadeau.' });
    if (groupIds.length > 20) return res.status(400).json({ error: 'Encaissement groupé : 20 personnes maximum.' });
  }
  const linePassages = new Set([queue_id].concat(groupIds));

  // Un ticket "cadeau" ne peut pas venir d'un encaissement en attente
  // (ça n'aurait pas de sens : un client déjà en train de se faire
  // servir n'est pas un cadeau à l'avance pour quelqu'un d'autre), et
  // exige le nom + téléphone + email du bénéficiaire pour un
  // rapprochement fiable plus tard.
  // Paiement avec une carte cadeau : { code } (ou la carte rattachée au passage) + montant pris dessus, revérifié sous verrou.
  const giftPay = req.body.gift_payment && typeof req.body.gift_payment === 'object'
    ? { code: req.body.gift_payment.code ? String(req.body.gift_payment.code).slice(0, 24) : null, cents: Number(req.body.gift_payment.amount_cents) } : null;
  if (giftPay) {
    if (!Number.isInteger(giftPay.cents) || giftPay.cents <= 0) return res.status(400).json({ error: 'Montant pris sur la carte cadeau invalide' });
    if (gift) return res.status(400).json({ error: 'Une carte cadeau ne peut pas s\'acheter avec une carte cadeau.' });
    if (giftPay.code && codeBlocked(req, res)) return;
  } else if (payment_method === 'cadeau') return res.status(400).json({ error: 'Moyen de paiement invalide' });

  if (gift) {
    if (queue_id) return res.status(400).json({ error: "Un cadeau ne peut pas venir d'un encaissement en attente" });
    if (!gift.recipient_name || !gift.recipient_phone || !gift.recipient_email) {
      return res.status(400).json({ error: 'Nom, téléphone et email du bénéficiaire sont requis pour un cadeau' });
    }
    const giftContactErr = contactError({ name: gift.recipient_name, email: gift.recipient_email, phone: gift.recipient_phone }, { emailRequired: true, phoneRequired: true });
    if (giftContactErr) return res.status(400).json({ error: 'Bénéficiaire du cadeau : ' + giftContactErr });
    // Le coiffeur actif (bulle sélectionnée) au moment de la vente
    // devient le coiffeur DÉSIGNÉ pour ce cadeau - le bénéficiaire
    // n'aura plus à en choisir un lui-même au kiosk/à la réservation en
    // ligne. Le vrai blocage se fait côté caisse.html (qui connaît
    // fidèlement l'état de sélection de bulle) - ce contrôle-ci n'est
    // qu'un filet de sécurité pour un appel direct à l'API sans session
    // de coiffeur du tout (ex: admin sans barber_id explicite dans le
    // corps de la requête).
    if (!req.actingBarberId && !req.body.barber_id) {
      return res.status(400).json({ error: 'Veuillez sélectionner votre profil (bulle coiffeur) avant de créer un cadeau' });
    }
  }

  // Normalisation des lignes : quantité ENTIÈRE (une quantité fractionnaire
  // faisait diverger le total de la vente de la somme de ses lignes, donc
  // le ticket Z), prix entier borné, type connu, textes bornés.
  const cleanItems = [];
  for (const it of items) {
    const qty = it.quantity === undefined || it.quantity === null ? 1 : Number(it.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      return res.status(400).json({ error: 'Quantité invalide (entier de 1 à ' + MAX_QTY + ')' });
    }
    const unitPrice = Math.max(0, Math.round(Number(it.unit_price_cents) || 0));
    if (unitPrice > MAX_UNIT_PRICE_CENTS) {
      return res.status(400).json({ error: 'Prix invalide' });
    }
    // Remise : prix AVANT remise de la ligne (jamais en dessous du prix encaissé).
    let originalPrice = it.original_price_cents === undefined || it.original_price_cents === null ? null : Math.round(Number(it.original_price_cents));
    if (originalPrice !== null && (!Number.isFinite(originalPrice) || originalPrice < unitPrice || originalPrice > MAX_UNIT_PRICE_CENTS)) {
      return res.status(400).json({ error: 'Remise invalide sur « ' + String(it.item_name || 'Article').slice(0, 60) + ' »' });
    }
    if (originalPrice === unitPrice) originalPrice = null;
    cleanItems.push({
      item_type: ITEM_TYPES.includes(it.item_type) ? it.item_type : 'product',
      // Identifiant catalogue jusqu'à 60 caractères (comme la colonne) : couper à 36 cassait le « reste à payer »
      // d'un supplément au nom long payé d'avance (ex. « cire_epilation_oreilles_pommettes_nez », 37 caractères).
      item_id: typeof it.item_id === 'string' && it.item_id ? it.item_id.slice(0, 60) : null,
      item_name: String(it.item_name || 'Article').slice(0, 255),
      unit_price_cents: unitPrice,
      original_price_cents: originalPrice,
      quantity: qty,
      barber_id: typeof it.barber_id === 'string' ? it.barber_id : null,
      // Ticket groupé : la personne (passage) de cette ligne - seulement l'un des passages réglés par ce ticket.
      queue_id: groupIds.length && typeof it.queue_id === 'string' && linePassages.has(it.queue_id) ? it.queue_id : null,
      // Recharge du crédit produits d'un coiffeur (ligne sans article : rien ne sort du stock).
      // Ligne « Carte cadeau » vendue (un montant, aucun article : rien ne sort du stock).
      gift_card: Boolean(gift && it.gift_card === true),
      credit_barber_id: typeof it.credit_barber_id === 'string' && it.credit_barber_id ? it.credit_barber_id.slice(0, 36) : null
    });
  }
  // Valeur de la carte vendue : la ligne « Carte cadeau » (à défaut tout le ticket : caisse pas encore rechargée).
  let giftValue = 0;
  if (gift) {
    const cardLines = cleanItems.filter((it) => it.gift_card);
    cardLines.forEach((it) => { it.item_type = 'product'; it.item_id = null; it.item_name = 'Carte cadeau'; });
    giftValue = (cardLines.length ? cardLines : cleanItems).reduce((a, it) => a + it.unit_price_cents * it.quantity, 0);
    if (giftValue < 100 || giftValue > GC.MAX_CARD_CENTS) return res.status(400).json({ error: 'Le montant de la carte cadeau doit être entre 1 € et ' + GC.MAX_CARD_CENTS / 100 + ' €.' });
  }
  const creditLines = cleanItems.filter((it) => it.credit_barber_id);
  if (creditLines.length && giftPay) return res.status(400).json({ error: 'Une recharge de crédit coiffeur ne se paie pas avec une carte cadeau.' });
  if (creditLines.length) {
    if (gift || req.body.balance) return res.status(400).json({ error: 'Une recharge de crédit coiffeur ne peut pas être un cadeau ni un reste à payer.' });
    creditLines.forEach((it) => { it.item_type = 'product'; it.item_id = null; });
    if (creditLines.some((it) => it.unit_price_cents < 1)) return res.status(400).json({ error: 'Montant de recharge invalide' });
  }

  // ---- Remise en caisse : motif obligatoire, jamais sur un cadeau ni une recharge, seuil au-delà duquel
  // le mot de passe admin est demandé (réglage du salon, 20 % par défaut). ----
  const discountCents = cleanItems.reduce((a, it) => a + (it.original_price_cents !== null ? (it.original_price_cents - it.unit_price_cents) * it.quantity : 0), 0);
  let discountInfo = null;
  if (discountCents > 0) {
    if (gift) return res.status(400).json({ error: 'Pas de remise sur une carte cadeau.' });
    if (creditLines.some((it) => it.original_price_cents !== null)) return res.status(400).json({ error: 'Pas de remise sur une recharge de crédit coiffeur.' });
    const d = req.body.discount && typeof req.body.discount === 'object' ? req.body.discount : {};
    const reason = String(d.reason || '').trim().slice(0, 100);
    if (!reason) return res.status(400).json({ error: 'Indiquez le motif de la remise.' });
    const grossCents = cleanItems.reduce((a, it) => a + (it.original_price_cents !== null ? it.original_price_cents : it.unit_price_cents) * it.quantity, 0);
    const s = await getSettings(req.salon.id);
    const rawMax = s.discount_admin_pct;
    const maxPct = rawMax === undefined || rawMax === null || rawMax === '' ? 20 : Number(rawMax);
    let byAdmin = !req.barberId;   // session admin (mot de passe) : pas de plafond
    if (!byAdmin && discountCents * 100 > maxPct * grossCents) {
      if (!discountApprovalValid(d.admin_token, req.salon.id)) {
        return res.status(403).json({ error: 'Remise au-delà de ' + maxPct + ' % : la validation par le mot de passe admin est requise.', admin_required: true, max_pct: maxPct });
      }
      byAdmin = 'validated';
    }
    let byName = "l'admin";
    const whoId = req.actingBarberId || req.barberId;
    if (whoId) { const [[w]] = await pool.query('SELECT name FROM barbers WHERE id = ? AND salon_id = ?', [whoId, req.salon.id]); if (w) byName = w.name; }
    if (byAdmin === 'validated') byName += ' (validé admin)';
    discountInfo = { cents: discountCents, label: String(d.label || '').trim().slice(0, 40) || null, reason, by: byName.slice(0, 100) };
  }

  let outcome;
  try {
    outcome = await withCashLock(req.salon.id, async (db) => {
      // 0. Même demande déjà enregistrée : on renvoie la vente existante.
      if (clientRequestId) {
        const [[existing]] = await db.query(
          'SELECT id, total_price_cents, payment_method, cash_cents, barber_id, ticket_number, gift_cents, gift_left_cents FROM sales WHERE salon_id = ? AND client_request_id = ?',
          [req.salon.id, clientRequestId]
        );
        if (existing) {
          const [[giftRow]] = await db.query('SELECT code FROM gift_cards WHERE sale_id = ? LIMIT 1', [existing.id]);
          const [[topUp]] = giftRow ? [[null]] : await db.query("SELECT id FROM gift_card_moves WHERE sale_id = ? AND kind = 'load' LIMIT 1", [existing.id]);
          return { duplicate: true, sale: existing, giftCode: giftRow ? giftRow.code : null, topUp: Boolean(topUp) };
        }
      }

      // 1. La caisse peut être verrouillée jusqu'au lendemain suite à une
      // clôture — vérifié ici côté serveur (pas seulement visuellement).
      const settings = await getSettings(req.salon.id, db);
      const lock = await getCaisseLock(req.salon.id, settings, db);
      if (lock) {
        throw new HttpError(423, lock.until
          ? lock.message + ' Réouverture prévue le ' + lock.until.toLocaleString('fr-FR', {
            day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
            timeZone: settings.timezone || 'Europe/Paris'
          }) + '.'
          : lock.message);
      }

      // 2. Client en attente d'encaissement : appartient à ce coiffeur, pas
      // déjà réglé. Le marquage "payé" est atomique (WHERE paid_at IS NULL)
      // ET annulé automatiquement si la suite échoue (transaction).
      let queueRow = null;
      let balanceSale = false;
      if (queue_id) {
        const [[row]] = await db.query(
          'SELECT barber_id, status, paid_at, prepaid_at, balance_paid_at, gift_card_id, client_name, email, phone FROM queue WHERE id = ? AND salon_id = ? FOR UPDATE',
          [queue_id, req.salon.id]
        );
        if (!row) throw new HttpError(404, 'Client introuvable');
        // Encaissement à l'avance : le client est encore dans la file (en attente ou en cours).
        const advance = row.status === 'waiting' || row.status === 'in_progress';
        // Un client pas encore attribué peut être réglé d'avance par n'importe quel coiffeur.
        if (req.actingBarberId && row.barber_id !== req.actingBarberId && req.body.balance) {
          throw new HttpError(403, "Ce n'est pas votre client.");
        }
        if (row.status === 'cancelled') throw new HttpError(409, 'Ce client a été annulé, impossible de l\'encaisser.');

        if (req.body.balance) {
          // Reste à payer après un paiement d'avance (supplément ajouté pendant la coupe).
          if (!row.prepaid_at || row.status !== 'done') throw new HttpError(409, 'Aucun reste à payer pour ce client.');
          const [markBalance] = await db.query(
            'UPDATE queue SET balance_paid_at = NOW() WHERE id = ? AND salon_id = ? AND balance_paid_at IS NULL',
            [queue_id, req.salon.id]
          );
          if (markBalance.affectedRows === 0) throw new HttpError(409, 'Le reste à payer de ce client a déjà été encaissé.');
          balanceSale = true;
        } else {
          if (row.paid_at) throw new HttpError(409, row.prepaid_at ? 'Ce client a déjà payé d\'avance.' : 'Ce client a déjà été encaissé.');
          const [markResult] = await db.query(
            'UPDATE queue SET paid_at = NOW(), prepaid_at = ' + (advance ? 'NOW()' : 'NULL') + ' WHERE id = ? AND salon_id = ? AND paid_at IS NULL',
            [queue_id, req.salon.id]
          );
          if (markResult.affectedRows === 0) {
            throw new HttpError(409, 'Ce client vient d\'être encaissé (probablement par un autre appareil).');
          }
        }
        queueRow = row;
      }

      // 2 bis. Encaissement groupé : chaque autre personne doit être terminée, pas encore réglée, sans cadeau.
      // Caisse partagée : un client d'un autre coiffeur peut être réglé ici (le payeur règle pour lui).
      // Exception : un membre du MÊME groupe de RDV que le payeur, encore en attente ou en cours (déjà au salon),
      // peut être réglé avec lui : il est alors « payé d'avance » (comme « Encaisser à l'avance ») et garde sa place.
      const groupRows = [];
      
      let payerGroupId = null;
      if (groupIds.length && queue_id) {
        const [[pg]] = await db.query('SELECT group_id FROM appointments WHERE promoted_queue_id = ? AND salon_id = ? AND group_id IS NOT NULL LIMIT 1', [queue_id, req.salon.id]);
        payerGroupId = pg ? pg.group_id : null;
      }
      for (const gid of groupIds) {
        const [[g]] = await db.query(
          'SELECT id, status, paid_at, gift_card_id, client_name, email, phone FROM queue WHERE id = ? AND salon_id = ? FOR UPDATE',
          [gid, req.salon.id]
        );
        if (!g) throw new HttpError(404, 'Un des clients du ticket groupé est introuvable.');
        let early = false;
        if (g.status === 'waiting' || g.status === 'in_progress') {
          const [[mg]] = payerGroupId
            ? await db.query('SELECT group_id FROM appointments WHERE promoted_queue_id = ? AND salon_id = ? AND group_id = ? LIMIT 1', [gid, req.salon.id, payerGroupId])
            : [[null]];
          // Paiement anticipé autorisé pour tout client du Timer, même hors du groupe du payeur.
          early = true;
        } else if (g.status !== 'done') throw new HttpError(409, g.client_name + " : prestation pas encore terminée, impossible de l'encaisser avec le groupe.");
        const [mark] = await db.query(
          'UPDATE queue SET paid_at = NOW(), prepaid_at = ' + (early ? 'NOW()' : 'NULL') + ' WHERE id = ? AND salon_id = ? AND paid_at IS NULL',
          [gid, req.salon.id]
        );
        if (mark.affectedRows === 0) throw new HttpError(409, g.client_name + " vient d'être encaissé (probablement par un autre appareil).");
        groupRows.push(g);
      }

      // 3. Coiffeur de la vente. Un id venant du corps de la requête doit
      // appartenir à CE salon (sinon on ignorerait silencieusement une
      // référence vers le coiffeur d'un autre salon).
      let barberId = req.actingBarberId || null;
      if (!barberId && req.body.barber_id) {
        const [[b]] = await db.query('SELECT id FROM barbers WHERE id = ? AND salon_id = ?', [req.body.barber_id, req.salon.id]);
        barberId = b ? b.id : null;
      }

      // Coiffeur "vendeur" / "réalisateur" par ligne (produit, prestation ou supplément) : peut différer du coiffeur qui encaisse.
      // Id validé (même salon, actif), sinon silencieusement ignoré (pas de blocage de la vente pour ça).
      const lineBarberIds = [...new Set(cleanItems.filter((it) => it.barber_id).map((it) => it.barber_id))];
      let validLineBarberIds = new Set();
      if (lineBarberIds.length) {
        const [rows] = await db.query(
          'SELECT id FROM barbers WHERE id IN (?) AND salon_id = ? AND active = 1',
          [lineBarberIds, req.salon.id]
        );
        validLineBarberIds = new Set(rows.map((r) => r.id));
      }

      // 4. Stock : vérifié sur la QUANTITÉ TOTALE par produit (deux lignes du
      // même produit comptaient chacune séparément), lignes verrouillées.
      const wantedByProduct = new Map();
      cleanItems.forEach((it) => {
        if (it.item_type === 'product' && it.item_id) {
          wantedByProduct.set(it.item_id, (wantedByProduct.get(it.item_id) || 0) + it.quantity);
        }
      });
      if (wantedByProduct.size) {
        const [stockRows] = await db.query(
          'SELECT id, name, stock_enabled, stock_quantity FROM products WHERE id IN (?) AND salon_id = ? FOR UPDATE',
          [[...wantedByProduct.keys()], req.salon.id]
        );
        for (const product of stockRows) {
          const wanted = wantedByProduct.get(product.id);
          if (product.stock_enabled && product.stock_quantity < wanted) {
            throw new HttpError(409,
              `Stock insuffisant pour "${product.name}" (${product.stock_quantity} restant, ${wanted} demandé${wanted > 1 ? 's' : ''})`);
          }
        }
      }

      // 5. Numéro de ticket séquentiel par salon (sous verrou : sans trou ni doublon).
      const [[{ next_ticket_number: ticketNumber }]] = await db.query(
        'SELECT COALESCE(MAX(ticket_number), 0) + 1 AS next_ticket_number FROM sales WHERE salon_id = ?',
        [req.salon.id]
      );

      // 6. Vente + lignes. Le total est la somme EXACTE des lignes.
      const saleId = crypto.randomUUID();
      let total = 0;
      // Taux de TVA "photographié" sur chaque ligne (taux de l'article au
      // moment de la vente) pour que le ticket Z reste juste si l'admin
      // change ensuite le taux.
      const vatList = await getVatRates(req.salon.id);
      const vatIdByItem = {};
      for (const type of Object.keys(VAT_TABLES)) {
        const ids = [...new Set(cleanItems.filter((it) => it.item_type === type && it.item_id).map((it) => it.item_id))];
        if (!ids.length) continue;
        const [vrows] = await db.query(`SELECT id, vat_rate_id FROM ${VAT_TABLES[type]} WHERE salon_id = ? AND id IN (?)`, [req.salon.id, ids]);
        vrows.forEach((r) => { vatIdByItem[type + ':' + r.id] = r.vat_rate_id; });
      }
      // Carte cadeau : solde relu sous verrou (deux caisses en même temps ne peuvent pas dépenser le même argent), puis réparti.
      let card = null, saleLines = cleanItems;
      if (giftPay) {
        card = await payingCard(db, req.salon.id, { code: giftPay.code, queueId: queue_id });
        const b = await GC.balanceOf(pool, card.id, { queueId: queue_id, requestId: clientRequestId });
        const due = cleanItems.reduce((a, it) => a + it.unit_price_cents * it.quantity, 0);
        if (giftPay.cents > due) throw new HttpError(400, 'Le montant pris sur la carte cadeau dépasse le total du ticket.');
        if (giftPay.cents > b.available) throw new HttpError(409, 'Il ne reste que ' + GC.euros(b.available) + ' disponibles sur cette carte cadeau : recommencez avec ce solde.');
        if (payment_method === 'cadeau' && giftPay.cents < due) throw new HttpError(400, 'La carte cadeau ne couvre pas tout le ticket : choisissez comment le client complète.');
        saleLines = GC.applyToLines(cleanItems, giftPay.cents);
      }
      const itemRows = saleLines.map((it) => {
        total += it.quantity * it.unit_price_cents;
        it.vat_rate = rateForItem(vatList, vatIdByItem[it.item_type + ':' + it.item_id]);
        const lineBarberId = it.barber_id && validLineBarberIds.has(it.barber_id) ? it.barber_id : null;
        return [crypto.randomUUID(), saleId, it.item_type, it.item_id, it.item_name, it.unit_price_cents, it.quantity, lineBarberId, it.vat_rate, it.queue_id, it.original_price_cents, it.gift_cents || 0];
      });
      // Paiement partagé : la part en espèces doit être strictement entre 0 et le total (le reste = carte).
      let cashCents = null;
      if (payment_method === 'partage') {
        cashCents = Number(req.body.cash_cents);
        if (!Number.isInteger(cashCents) || cashCents <= 0 || cashCents >= total) {
          throw new HttpError(400, 'Paiement partagé : la part en espèces doit être comprise entre 0 et le total du ticket.');
        }
      }
      // Montant donné en espèces : une trace pour contrôler le rendu. Absurde ou absent : ignoré, jamais une raison de refuser la
      // vente (la carte d'un paiement partagé est peut-être déjà débitée).
      const cashDue = payment_method === 'especes' ? total : cashCents;
      const got = Number(req.body.cash_received_cents);
      const cashReceived = cashDue > 0 && req.body.cash_received_cents != null && Number.isInteger(got) && got >= cashDue && got <= 10000000 ? got : null;
      await db.query(
        'INSERT INTO sales (id, salon_id, barber_id, payment_method, total_price_cents, cash_cents, ticket_number, queue_id, client_request_id, card_manual_by, discount_cents, discount_label, discount_reason, discount_by, cash_received_cents, gift_cents, gift_card_id, gift_sold_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [saleId, req.salon.id, barberId, giftPay && total === 0 ? 'cadeau' : payment_method, total, cashCents, ticketNumber, queue_id || null, clientRequestId, cardManualBy,
          discountInfo ? discountInfo.cents : 0, discountInfo ? discountInfo.label : null, discountInfo ? discountInfo.reason : null, discountInfo ? discountInfo.by : null, cashReceived, giftPay ? giftPay.cents : 0, card ? card.id : null, gift ? giftValue : 0]
      );
      await db.query(
        'INSERT INTO sale_items (id, sale_id, item_type, item_id, item_name, unit_price_cents, quantity, barber_id, vat_rate, queue_id, original_price_cents, gift_cents) VALUES ?',
        [itemRows]
      );

      // 6 ter. Paiement par carte cadeau : le mouvement est écrit avec la vente (tout ou rien).
      let giftUsed = null;
      if (card) {
        const whoId = req.actingBarberId || req.barberId;
        const [[w]] = whoId ? await db.query('SELECT name FROM barbers WHERE id = ? AND salon_id = ?', [whoId, req.salon.id]) : [[null]];
        const left = await GC.addMove(db, { salonId: req.salon.id, cardId: card.id, kind: 'use', cents: -giftPay.cents, by: w ? w.name : "l'admin", saleId, queueId: queue_id,
          label: cleanItems.map((it) => (it.quantity > 1 ? it.quantity + ' × ' : '') + it.item_name).join(', ') });
        await db.query('UPDATE sales SET gift_left_cents = ? WHERE id = ?', [left, saleId]);
        if (clientRequestId) await db.query('DELETE FROM gift_card_holds WHERE id = ?', [clientRequestId]);
        giftUsed = { cents: giftPay.cents, left_cents: left, card };
      }

      // 6 bis. Recharges de crédit produits : +montant sur le crédit du coiffeur, lié à cette vente.
      if (creditLines.length) {
        const ids = [...new Set(creditLines.map((it) => it.credit_barber_id))];
        const [okBarbers] = await db.query('SELECT id FROM barbers WHERE salon_id = ? AND id IN (?)', [req.salon.id, ids]);
        if (okBarbers.length !== ids.length) throw new HttpError(400, 'Recharge : coiffeur introuvable');
        for (const it of creditLines) {
          await db.query(
            "INSERT INTO barber_credit_moves (id, salon_id, barber_id, kind, amount_cents, sale_id, note) VALUES (?, ?, ?, 'recharge', ?, ?, ?)",
            [crypto.randomUUID(), req.salon.id, it.credit_barber_id, it.unit_price_cents * it.quantity, saleId, 'Ticket n° ' + ticketNumber + ' (' + payment_method + ')']);
        }
      }

      // 7. Décompte du stock (uniquement les produits à stock géré).
      for (const [productId, qty] of wantedByProduct) {
        await db.query(
          'UPDATE products SET stock_quantity = GREATEST(0, stock_quantity - ?) WHERE id = ? AND salon_id = ? AND stock_enabled = 1',
          [qty, productId, req.salon.id]
        );
      }

      // 8. Cadeau : créé dans la même transaction que la vente qui l'a payé.
      let giftInfo = null;
      if (gift) {
        const itemsSnapshot = cleanItems.filter((it) => !it.gift_card).map((it) => ({
          item_type: it.item_type, item_id: it.item_id, item_name: it.item_name,
          unit_price_cents: it.unit_price_cents, quantity: it.quantity
        }));
        const [[seller]] = barberId ? await db.query('SELECT name FROM barbers WHERE id = ?', [barberId]) : [[null]];
        // Il a déjà une carte et l'équipe a choisi « Ajouter » : même carte, même code. Si ce n'est plus possible (bloquée entre-temps,
        // plafond), on crée une nouvelle carte plutôt que de refuser : le terminal a peut-être déjà débité le client.
        const topUp = gift.top_up === true ? await GC.reloadable(db, req.salon.id, gift.recipient_email, gift.recipient_name, giftValue) : null;
        if (topUp) {
          const own = await GC.lockCard(db, req.salon.id, { id: topUp.id });
          const left = await GC.addMove(db, { salonId: req.salon.id, cardId: own.id, kind: 'load', cents: giftValue, label: GC.TOP_UP_LABEL, by: seller ? seller.name : "l'admin", saleId });
          giftInfo = { topUp: own, left };
        } else {
        const code = GC.generateCode(), giftId = crypto.randomUUID();
        await db.query(
          `INSERT INTO gift_cards (id, salon_id, sale_id, recipient_name, recipient_phone, recipient_email, amount_cents, items_json, code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [giftId, req.salon.id, saleId, gift.recipient_name, gift.recipient_phone, gift.recipient_email, giftValue, JSON.stringify(itemsSnapshot), code]
        );
        await GC.addMove(db, { salonId: req.salon.id, cardId: giftId, kind: 'load', cents: giftValue, label: 'Achat de la carte', by: seller ? seller.name : "l'admin", saleId });
        giftInfo = { code, itemsSnapshot };
        }
      }

      return {
        duplicate: false,
        sale: { id: saleId, total_price_cents: total, payment_method: giftPay && total === 0 ? 'cadeau' : payment_method, cash_cents: cashCents, barber_id: barberId, ticket_number: ticketNumber },
        queueRow, groupRows, giftInfo, balanceSale, giftUsed
      };
    });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  if (outcome.duplicate) {
    // Demande déjà traitée : on renvoie la vente d'origine, sans rien refaire
    // (ni point de fidélité, ni second email).
    return res.json({
      ok: true, duplicate: true,
      sale: {
        id: outcome.sale.id, total_price_cents: outcome.sale.total_price_cents, payment_method: outcome.sale.payment_method, cash_cents: outcome.sale.cash_cents == null ? null : outcome.sale.cash_cents,
        barber_id: outcome.sale.barber_id, ticket_number: outcome.sale.ticket_number
      },
      gift: outcome.giftCode ? Object.assign(couponCode(outcome.giftCode), { email_sent: true }) : outcome.topUp ? { topped_up: true, email_sent: true } : null,
      gift_used: outcome.sale.gift_cents ? { cents: outcome.sale.gift_cents, left_cents: outcome.sale.gift_left_cents } : null
    });
  }

  // ---- Après validation de la transaction : effets secondaires ----
  // Le reste à payer d'un client déjà réglé d'avance ne redonne pas de point (un passage = un point).
  if (outcome.queueRow && !outcome.balanceSale) {
    // Ce passage vient d'être réellement payé : +1 point de fidélité.
    // Cartes de fidélité : chaque carte compte seulement si un de SES articles est sur les lignes de ce client.
    const linesOf = (qid) => cleanItems.filter((l) => (l.queue_id || outcome.queueRow.id) === qid);
    await earnLoyaltyPoint(req.salon.id, outcome.queueRow, linesOf(outcome.queueRow.id));
    // Ticket groupé : chaque personne réglée garde son point de passage.
    for (const g of outcome.groupRows || []) await earnLoyaltyPoint(req.salon.id, g, linesOf(g.id));
    // Une récompense de fidélité était appliquée à ce ticket (gagnée à
    // un passage précédent) — on la consomme maintenant.
    // Remise prestation OU produit : retire les points du palier correspondant (s'il est bien atteint).
    // Palier d'une carte (remise prestation / produit, article offert) : retire les points de CE palier.
    // Format { card_id, tier_id } ; l'ancien 'service' / 'product' reste accepté (caisse pas encore rechargée).
    if (loyalty_redeem) {
      const key = clientKey(outcome.queueRow);
      const reqRedeem = typeof loyalty_redeem === 'string' ? loyalty_redeem
        : (loyalty_redeem && typeof loyalty_redeem.card_id === 'string' && typeof loyalty_redeem.tier_id === 'string'
          ? { card_id: loyalty_redeem.card_id.slice(0, 36), tier_id: loyalty_redeem.tier_id.slice(0, 36) } : null);
      if (key && reqRedeem) await require('../lib/loyaltyCards').redeem(req.salon.id, key, reqRedeem);
    }
  }

  let giftResult = null;
  if (outcome.giftInfo) {
    let giftEmailSent = true;
    const top = outcome.giftInfo.topUp;
    try {
      if (top) await sendGiftTopUp(req.salon.id, top.recipient_email, {
        recipientName: top.recipient_name, added: GC.euros(giftValue), left: GC.euros(outcome.giftInfo.left), code: top.code,
        accountUrl: compteLink(req, { email: top.recipient_email })
      });
      else await sendGiftConfirmation(req.salon.id, gift.recipient_email, {
        recipientName: gift.recipient_name,
        amountEur: GC.euros(giftValue),
        items: outcome.giftInfo.itemsSnapshot,
        code: outcome.giftInfo.code,
        accountUrl: compteLink(req, { email: gift.recipient_email })
      });
    } catch (err) {
      // N'empêche jamais la vente si l'email échoue (ex. SMTP salon pas
      // configuré) — le code reste consultable par le super admin/admin
      // si besoin, journalisé pour investigation, ET remonté au
      // frontend (giftEmailSent = false) pour que le coiffeur sache
      // qu'il doit donner le code au client autrement (le ticket
      // imprimé ne contient pas le code cadeau aujourd'hui).
      giftEmailSent = false;
      console.error('[gift] envoi email de confirmation échoué:', err.message);
    }
    // Carte rechargée : jamais son code ni son solde (celui qui offre n'a pas à pouvoir dépenser le crédit déjà dessus).
    giftResult = top ? { topped_up: true, recipient_name: top.recipient_name, email_sent: giftEmailSent } : Object.assign(couponCode(outcome.giftInfo.code), { email_sent: giftEmailSent });
  }

  // Paiement par carte : le bénéficiaire est prévenu à chaque utilisation (il voit tout de suite un usage qui n'est pas le sien).
  const gu = outcome.giftUsed;
  if (gu) {
    sendGiftUsed(req.salon.id, gu.card.recipient_email, {
      recipientName: gu.card.recipient_name, used: GC.euros(gu.cents), left: GC.euros(gu.left_cents),
      lines: cleanItems.map((it) => ({ name: (it.quantity > 1 ? it.quantity + ' × ' : '') + it.item_name, price: GC.euros(it.unit_price_cents * it.quantity) })),
      accountUrl: compteLink(req, { email: gu.card.recipient_email })
    }).catch((err) => console.error('[gift] email « carte utilisée » non envoyé :', err.message));
  }

  res.json({ ok: true, sale: outcome.sale, gift: giftResult, gift_used: gu ? { cents: gu.cents, left_cents: gu.left_cents } : null });
}));

/**
 * Historique des ventes (admin uniquement) — pour le suivi/reporting,
 * avec filtre par plage de dates optionnel.
 */
router.get('/', requireAdminOrBarber, wrap(async (req, res) => {
  const conditions = ['s.salon_id = ?'];
  const params = [req.salon.id];
  if (req.query.date_from) { conditions.push('s.created_at >= ?'); params.push(req.query.date_from + ' 00:00:00'); }
  if (req.query.date_to) { conditions.push('s.created_at <= ?'); params.push(req.query.date_to + ' 23:59:59'); }
  if (req.query.since) {
    const mysqlDatetime = String(req.query.since).replace('T', ' ').replace('Z', '');
    conditions.push('s.created_at > ?');
    params.push(mysqlDatetime);
  }
  // Historique de caisse (tiroir de caisse.html) : SEULEMENT la journee en cours, remise a zero
  // chaque lendemain a la reouverture de la caisse. Impose cote serveur pour un coiffeur connecte
  // par PIN (l'admin garde l'historique complet, sauf s'il demande today=1 comme la caisse).
  if (req.actingBarberId || req.query.today === '1') {
    const dayStart = caisseDayStartUtc(await getSettings(req.salon.id));
    conditions.push('s.created_at >= ?');
    params.push(dayStart);
  }
  // Filtre "historique de caisse" : n'importe quelle vente où ce
  // coiffeur apparaît quelque part - qu'il ait fait toute la vente, OU
  // qu'il ait juste vendu un des produits dedans (sale_items.barber_id).
  if (req.query.barber_id) {
    conditions.push('(s.barber_id = ? OR EXISTS (SELECT 1 FROM sale_items si2 WHERE si2.sale_id = s.id AND si2.barber_id = ?))');
    params.push(req.query.barber_id, req.query.barber_id);
  }

  const [sales] = await pool.query(
    `SELECT s.*, b.name AS barber_name, qq.client_name AS client_name FROM sales s LEFT JOIN barbers b ON b.id = s.barber_id
     LEFT JOIN queue qq ON qq.id = s.queue_id
     WHERE ${conditions.join(' AND ')} ORDER BY s.created_at DESC LIMIT 500`,
    params
  );
  const ids = sales.map((s) => s.id);
  let itemsBySale = {};
  if (ids.length) {
    // Ticket groupé : nom de la personne de chaque ligne (person_name), pour le réimprimer à l'identique.
    const [items] = await pool.query(
      'SELECT si.*, q.client_name AS person_name FROM sale_items si LEFT JOIN queue q ON q.id = si.queue_id WHERE si.sale_id IN (?)', [ids]);
    items.forEach((it) => { (itemsBySale[it.sale_id] = itemsBySale[it.sale_id] || []).push(it); });
  }
  // Paiement d'avance (client réglé avant sa coupe) / reste à payer (complément réglé ensuite) : la vente est
  // passée au moment où le passage a été marqué prepaid_at / balance_paid_at (même transaction, à la seconde près).
  let flagsBySale = {};
  if (ids.length) {
    const [flags] = await pool.query(
      `SELECT s.id AS sale_id,
              MAX(q.prepaid_at IS NOT NULL AND ABS(TIMESTAMPDIFF(SECOND, q.prepaid_at, s.created_at)) <= 120) AS advance,
              MAX(q.balance_paid_at IS NOT NULL AND ABS(TIMESTAMPDIFF(SECOND, q.balance_paid_at, s.created_at)) <= 120) AS balance
       FROM sales s
       JOIN queue q ON q.id = s.queue_id OR q.id IN (SELECT si.queue_id FROM sale_items si WHERE si.sale_id = s.id AND si.queue_id IS NOT NULL)
       WHERE s.id IN (?) GROUP BY s.id`, [ids]);
    flags.forEach((f) => { flagsBySale[f.sale_id] = { advance: !!Number(f.advance), balance: !!Number(f.balance) }; });
  }

  res.json({
    ok: true,
    items: sales.map((s) => Object.assign({}, s, {
      created_at: utcIso(s.created_at),
      items: itemsBySale[s.id] || [],
      advance: !!(flagsBySale[s.id] && flagsBySale[s.id].advance && !flagsBySale[s.id].balance),
      balance: !!(flagsBySale[s.id] && flagsBySale[s.id].balance)
    })),
    total_revenue_cents: sales.reduce((a, s) => a + s.total_price_cents, 0)
  });
}));

/* ---------- Carte cadeau en crédit (voir lib/giftCards.js) ---------- */

/** Code d'une carte vendue, avec de quoi l'imprimer en code-barres (scan : les chiffres, bars : les barres pour l'écran). */
function couponCode(code) { const s = giftScan.toScan(code); return s ? { code, scan: s, bars: giftScan.bars(s) } : { code }; }

// Codes faux : on ne compte QUE les codes inconnus, et on ne remet jamais le compteur à zéro sur un succès (sinon quelqu'un
// qui connaît UN code valide relancerait son compteur entre deux séries d'essais).
const CODE_LIMIT = { max: 15, windowMs: 15 * 60 * 1000, blockMs: 15 * 60 * 1000 };
function codeBlocked(req, res) {
  const blockedFor = isBlocked('gift-lookup:' + req.salon.id + ':' + (req.ip || 'unknown'));
  if (!blockedFor) return false;
  res.set('Retry-After', String(blockedFor));
  res.status(429).json({ error: 'Trop de tentatives, réessayez dans ' + Math.ceil(blockedFor / 60) + ' min.' });
  return true;
}
async function cardByCode(req, code) {
  const card = await GC.findCard(pool, req.salon.id, { code: GC.normCode(code) });
  if (!card) recordFailure('gift-lookup:' + req.salon.id + ':' + (req.ip || 'unknown'), CODE_LIMIT);
  return card || null;
}

/**
 * Solde d'une carte, pour la caisse : par son code, ou celle rattachée au passage (queue_id : RDV réservé avec la carte, ou code
 * déjà saisi à la borne). Ne dépense rien.
 */
router.post('/gift-cards/check', requireAdminOrBarber, wrap(async (req, res) => {
  const queueId = typeof req.body.queue_id === 'string' ? req.body.queue_id.slice(0, 36) : '';
  let card = null;
  if (req.body.code) {
    if (codeBlocked(req, res)) return;
    card = await cardByCode(req, req.body.code);
    if (!card) return res.status(404).json({ error: 'Code introuvable pour ce salon' });
  } else {
    const [[row]] = await pool.query('SELECT g.id, g.recipient_name, g.voided_at, g.amount_cents FROM queue q JOIN gift_cards g ON g.id = q.gift_card_id WHERE q.id = ? AND q.salon_id = ? AND g.salon_id = q.salon_id', [queueId, req.salon.id]);
    if (!row) return res.status(404).json({ error: 'Aucune carte cadeau rattachée à ce client' });
    card = row;
  }
  if (card.voided_at) return res.status(409).json({ error: 'Cette carte cadeau est bloquée.' });
  const b = await GC.balanceOf(pool, card.id, { queueId });
  const out = { recipient_name: card.recipient_name, balance_cents: b.balance, held_cents: b.held, available_cents: b.available };
  // « Voir le solde » : les derniers mouvements, seulement avec le code de la carte.
  if (req.body.code && req.body.with_moves === true) out.moves = ((await GC.history(pool, [card.id]))[card.id] || []).slice(0, 5).map((m) => ({ kind: m.kind, amount_cents: m.amount_cents, label: m.label, at: m.at }));
  res.json({ ok: true, card: out });
}));

/** Vente d'une carte : ce bénéficiaire en a-t-il déjà une ? Seulement oui / non et le nom, jamais le solde ni le code. */
router.post('/gift-cards/existing', requireAdminOrBarber, wrap(async (req, res) => {
  const cents = Number(req.body.amount_cents);
  const card = Number.isInteger(cents) && cents > 0 ? await GC.reloadable(pool, req.salon.id, String(req.body.email || '').slice(0, 255), String(req.body.name || '').slice(0, 255), cents) : null;
  res.json({ ok: true, card: card ? { recipient_name: card.recipient_name } : null });
}));

/**
 * Client sans son code : on l'envoie à l'adresse de la carte, jamais à l'écran (donner l'email d'un autre ne sert à rien), et la
 * réponse est la même qu'il y ait une carte ou non.
 */
const SEND_LIMIT = { max: 10, windowMs: 15 * 60 * 1000, blockMs: 15 * 60 * 1000 }, SEND_MAIL_LIMIT = { max: 3, windowMs: 60 * 60 * 1000, blockMs: 60 * 60 * 1000 };
router.post('/gift-cards/send-code', requireAdminOrBarber, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 255);
  if (contactError({ email }, { emailRequired: true, nameRequired: false })) return res.status(400).json({ error: 'Email invalide' });
  const keys = [['gift-send:' + req.salon.id + ':' + (req.ip || 'unknown'), SEND_LIMIT], ['gift-send:' + req.salon.id + ':' + email, SEND_MAIL_LIMIT]];
  if (keys.some((k) => isBlocked(k[0]))) return res.status(429).json({ error: 'Trop d\'envois, réessayez plus tard.' });
  keys.forEach((k) => recordFailure(k[0], k[1]));
  if (!(await mailReady(req.salon.id))) return res.status(502).json({ error: 'Les emails du salon ne sont pas configurés (Réglages).' });
  const [cards] = await pool.query(
    'SELECT id, code, recipient_name, recipient_email FROM gift_cards WHERE salon_id = ? AND LOWER(TRIM(recipient_email)) = ? AND voided_at IS NULL AND used_at IS NULL AND merged_into IS NULL ORDER BY created_at LIMIT 10', [req.salon.id, email]);
  if (cards.length) {
    const bal = await GC.balances(pool, cards.map((c) => c.id));
    sendGiftCode(req.salon.id, cards[0].recipient_email, { recipientName: cards[0].recipient_name, cards: cards.map((c) => ({ code: c.code, left: GC.euros(bal[c.id].balance) })), accountUrl: compteLink(req, { email }) })
      .catch((err) => console.error('[gift] code non renvoyé :', err.message));
  }
  res.json({ ok: true });
}));

/** Avant de lancer le terminal pour le complément : garde la part « carte cadeau » quelques minutes pour cette demande. */
router.post('/gift-cards/hold', requireAdminOrBarber, wrap(async (req, res) => {
  const requestId = typeof req.body.client_request_id === 'string' && /^[0-9a-fA-F-]{16,64}$/.test(req.body.client_request_id) ? req.body.client_request_id : null;
  const cents = Number(req.body.amount_cents), queueId = typeof req.body.queue_id === 'string' ? req.body.queue_id.slice(0, 36) : '';
  if (!requestId || !Number.isInteger(cents) || cents <= 0) return res.status(400).json({ error: 'Demande invalide' });
  if (req.body.code && codeBlocked(req, res)) return;
  try {
    await withCashLock(req.salon.id, async (db) => {
      const card = await payingCard(db, req.salon.id, { code: req.body.code, queueId });
      const b = await GC.balanceOf(pool, card.id, { queueId, requestId });
      if (b.available < cents) throw new HttpError(409, 'Il ne reste que ' + GC.euros(b.available) + ' disponibles sur cette carte cadeau.');
      await db.query('DELETE FROM gift_card_holds WHERE expires_at < NOW() - INTERVAL 1 DAY');
      await db.query('REPLACE INTO gift_card_holds (id, gift_card_id, amount_cents, expires_at) VALUES (?, ?, ?, NOW() + INTERVAL ? MINUTE)', [requestId, card.id, cents, GC.HOLD_MINUTES]);
    });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  res.json({ ok: true });
}));

/** Carte qui paie : par son code, sinon seulement celle rattachée au passage encaissé. Verrouillée jusqu'à la fin de la vente. */
async function payingCard(db, salonId, by) {
  let id = null;
  if (!by.code) {
    const [[row]] = await db.query('SELECT gift_card_id FROM queue WHERE id = ? AND salon_id = ?', [by.queueId || '', salonId]);
    id = row && row.gift_card_id;
    if (!id) throw new HttpError(400, 'Code de la carte cadeau requis');
  }
  const card = await GC.lockCard(db, salonId, id ? { id } : { code: GC.normCode(by.code) });
  if (!card) throw new HttpError(404, 'Carte cadeau introuvable pour ce salon');
  if (card.voided_at) throw new HttpError(409, 'Cette carte cadeau est bloquée.');
  return card;
}

// Ancien fonctionnement (toute la carte d'un coup) : une caisse pas encore rechargée ne doit surtout plus pouvoir vider une carte.
router.post('/gift-cards/:id/redeem', requireAdminOrBarber, (req, res) => {
  res.status(410).json({ error: 'La carte cadeau fonctionne maintenant en crédit : rechargez la page de la caisse, puis touchez « Carte cadeau » dans le ticket.' });
});

/** Borne (public) : le code est-il bon, et combien reste-t-il ? Jamais l'email, le téléphone ni le nom complet du bénéficiaire. */
router.get('/gift-cards/lookup', wrap(async (req, res) => {
  if (!req.query.code) return res.status(400).json({ error: 'Code requis' });
  if (codeBlocked(req, res)) return;
  const card = await cardByCode(req, req.query.code);
  if (!card) return res.status(404).json({ error: 'Code introuvable pour ce salon' });
  if (card.voided_at) return res.status(409).json({ error: 'Cette carte cadeau est bloquée. Présentez-vous à l\'accueil.' });
  const b = await GC.balanceOf(pool, card.id);
  if (b.available <= 0) return res.status(409).json({ error: b.balance > 0 ? 'Tout le crédit de cette carte est déjà mis de côté pour un rendez-vous.' : 'Cette carte cadeau est terminée : il ne reste plus de crédit.' });
  res.json({ ok: true, gift: { first_name: String(card.recipient_name || '').trim().split(/\s+/)[0].slice(0, 40), available_cents: b.available, items: [] } });
}));

module.exports = router;

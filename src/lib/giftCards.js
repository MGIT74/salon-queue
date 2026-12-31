const crypto = require('crypto');
const { pool, utcIso } = require('../db');

/**
 * Carte cadeau en crédit. Le solde est TOUJOURS recalculé ici à partir des mouvements (gift_card_moves) : ni la caisse ni le
 * téléphone du client ne l'envoient jamais. « Disponible » = solde - ce qui est mis de côté (RDV réservés avec la carte, et
 * complément CB en cours sur le terminal).
 */
const MAX_CARD_CENTS = 100000;   // 1 000 € par carte
const HOLD_MINUTES = 15;

// Alphabet sans caractères ambigus à l'oral / à l'écrit (pas de 0/O, 1/I).
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function generateCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return code;
}
/** « k7mp 4xwd » ou « K7MP-4XWD » -> « K7MP4XWD ». */
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

/**
 * RDV qui met de l'argent de côté, tant qu'il est vraiment à venir ou pas encore encaissé. Calculé (rien à « libérer ») :
 * annulé, supprimé, absent, ou resté sans suite plus d'un jour après son heure -> l'argent est de nouveau disponible.
 */
const ACTIVE_HOLD = `a.gift_card_id IS NOT NULL AND a.gift_hold_cents > 0 AND a.status NOT IN ('cancelled', 'no_show')
  AND a.scheduled_at > UTC_TIMESTAMP() - INTERVAL 1 DAY
  AND (a.promoted_queue_id IS NULL OR (q.status IN ('waiting', 'in_progress', 'done') AND q.paid_at IS NULL))`;

/**
 * Soldes de plusieurs cartes : { [id]: { balance, held, available } } en centimes.
 * opts.queueId : passage en cours d'encaissement (ce que SON rendez-vous a mis de côté lui est utilisable) ;
 * opts.requestId : demande d'encaissement en cours (sa propre réserve ne le bloque pas).
 */
async function balances(db, ids, opts = {}) {
  const out = {};
  const list = [...new Set((ids || []).filter(Boolean))];
  if (!list.length) return out;
  list.forEach((id) => { out[id] = { balance: 0, held: 0, available: 0 }; });
  const [sums] = await db.query('SELECT gift_card_id AS id, SUM(amount_cents) AS n FROM gift_card_moves WHERE gift_card_id IN (?) GROUP BY gift_card_id', [list]);
  sums.forEach((r) => { out[r.id].balance = Number(r.n); });
  const [appts] = await db.query(
    `SELECT a.gift_card_id AS id, SUM(a.gift_hold_cents) AS n FROM appointments a LEFT JOIN queue q ON q.id = a.promoted_queue_id
     WHERE a.gift_card_id IN (?) AND ${ACTIVE_HOLD} AND (a.promoted_queue_id IS NULL OR a.promoted_queue_id <> ?) GROUP BY a.gift_card_id`, [list, opts.queueId || '']);
  appts.forEach((r) => { out[r.id].held += Number(r.n); });
  const [holds] = await db.query('SELECT gift_card_id AS id, SUM(amount_cents) AS n FROM gift_card_holds WHERE gift_card_id IN (?) AND expires_at > NOW() AND id <> ? GROUP BY gift_card_id', [list, opts.requestId || '']);
  holds.forEach((r) => { out[r.id].held += Number(r.n); });
  list.forEach((id) => { out[id].available = Math.max(0, out[id].balance - out[id].held); });
  return out;
}
async function balanceOf(db, id, opts) { return (await balances(db, [id], opts))[id]; }

/** Écrit un mouvement puis met à jour le repère « carte terminée » (used_at) dont se servent les listes. */
async function addMove(db, m) {
  await db.query(
    'INSERT INTO gift_card_moves (id, salon_id, gift_card_id, kind, amount_cents, label, by_name, sale_id, queue_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [crypto.randomUUID(), m.salonId, m.cardId, m.kind, m.cents, m.label ? String(m.label).slice(0, 255) : null, m.by ? String(m.by).slice(0, 100) : null, m.saleId || null, m.queueId || null]);
  const [[{ n }]] = await db.query('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM gift_card_moves WHERE gift_card_id = ?', [m.cardId]);
  const left = Number(n);
  await db.query('UPDATE gift_cards SET used_at = ' + (left <= 0 ? 'COALESCE(used_at, NOW())' : 'NULL') + ' WHERE id = ?', [m.cardId]);
  return left;
}

/** Historique d'une ou plusieurs cartes, du plus récent au plus ancien : { [id]: [{ kind, amount_cents, label, by, at }] }. */
async function history(db, ids) {
  const out = {};
  if (!ids.length) return out;
  const [rows] = await db.query('SELECT gift_card_id, kind, amount_cents, label, by_name, created_at FROM gift_card_moves WHERE gift_card_id IN (?) ORDER BY created_at DESC, kind = \'load\'', [ids]);
  rows.forEach((r) => { (out[r.gift_card_id] = out[r.gift_card_id] || []).push({ kind: r.kind, amount_cents: r.amount_cents, label: r.label, by: r.by_name || null, at: utcIso(r.created_at) }); });
  return out;
}

/**
 * Répartit la part « carte cadeau » sur les lignes du ticket, dans l'ordre. Chaque ligne garde en prix unitaire l'argent
 * réellement encaissé (chiffre d'affaires, TVA et clôture restent justes sans rien compter deux fois) et en gift_cents ce que la
 * carte a payé. Une ligne de plusieurs articles payée en partie est coupée pour garder des prix entiers.
 */
function applyToLines(lines, cents) {
  let left = cents;
  const out = [];
  lines.forEach((l) => {
    const push = (quantity, giftEach) => { if (quantity > 0) out.push(Object.assign({}, l, { quantity, unit_price_cents: l.unit_price_cents - giftEach, full_unit_cents: l.unit_price_cents, gift_cents: giftEach * quantity })); };
    const unit = l.unit_price_cents;
    if (left <= 0 || unit <= 0) { push(l.quantity, 0); return; }
    const full = Math.min(l.quantity, Math.floor(left / unit));
    push(full, unit); left -= full * unit;
    let rest = l.quantity - full;
    if (rest > 0 && left > 0) { push(1, left); left = 0; rest -= 1; }
    push(rest, 0);
  });
  return out;
}

/** La carte par son code (ou par celle rattachée au passage), verrouillée jusqu'à la fin de la transaction. */
async function lockCard(db, salonId, by) {
  const [[card]] = await db.query(
    'SELECT id, code, recipient_name, recipient_email, voided_at FROM gift_cards WHERE salon_id = ? AND ' + (by.id ? 'id = ?' : 'code = ?') + ' FOR UPDATE',
    [salonId, by.id || by.code]);
  return card || null;
}

/** Vente supprimée (fiche client effacée par l'admin) : le crédit utilisé revient sur la carte. */
async function refundSale(db, salonId, saleId) {
  const [used] = await db.query("SELECT gift_card_id, SUM(amount_cents) AS n FROM gift_card_moves WHERE salon_id = ? AND sale_id = ? AND kind IN ('use', 'refund') GROUP BY gift_card_id", [salonId, saleId]);
  for (const u of used) if (Number(u.n) < 0) await addMove(db, { salonId, cardId: u.gift_card_id, kind: 'refund', cents: -Number(u.n), label: 'Vente annulée', by: "l'admin", saleId });
}

const euros = (c) => (c / 100).toFixed(2).replace('.', ',') + ' €';

module.exports = { MAX_CARD_CENTS, HOLD_MINUTES, generateCode, normCode, balances, balanceOf, addMove, history, applyToLines, lockCard, refundSale, euros };

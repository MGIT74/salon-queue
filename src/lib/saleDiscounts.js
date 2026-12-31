const { pool, utcIso } = require('../db');

/**
 * Remises accordées en caisse, par passage (ligne de file) : pour les tiroirs « détails du client »
 * (caisse, Mon poste, dashboard) et l'historique des passages. Ticket groupé : chaque passage a ses
 * propres lignes (sale_items.queue_id), sinon c'est le passage de la vente (sales.queue_id).
 * Renvoie { [queue_id]: { discount_cents, original_cents, paid_cents, label, reason, by, ticket_number,
 * payment_method, at } }.
 */
async function discountsByQueueId(salonId, queueIds) {
  const ids = [...new Set((queueIds || []).filter(Boolean))];
  if (!ids.length) return {};
  const [rows] = await pool.query(
    `SELECT COALESCE(si.queue_id, s.queue_id) AS qid, s.id AS sale_id, s.discount_label, s.discount_reason, s.discount_by,
            s.ticket_number, s.payment_method, s.created_at,
            SUM(CASE WHEN si.original_price_cents IS NOT NULL THEN si.quantity * si.original_price_cents ELSE si.quantity * si.unit_price_cents + si.gift_cents END) AS original_cents,
            SUM(si.quantity * si.unit_price_cents + si.gift_cents) AS paid_cents
     FROM sales s JOIN sale_items si ON si.sale_id = s.id
     WHERE s.salon_id = ? AND s.discount_cents > 0 AND COALESCE(si.queue_id, s.queue_id) IN (?)
     GROUP BY COALESCE(si.queue_id, s.queue_id), s.id
     ORDER BY s.created_at`,
    [salonId, ids]
  );
  const out = {};
  rows.forEach((r) => {
    const original = Number(r.original_cents) || 0, paid = Number(r.paid_cents) || 0;
    if (original <= paid) return;   // ticket groupé : remise sur les lignes d'une autre personne
    const prev = out[r.qid];
    out[r.qid] = {
      discount_cents: (prev ? prev.discount_cents : 0) + original - paid,
      original_cents: (prev ? prev.original_cents : 0) + original,
      paid_cents: (prev ? prev.paid_cents : 0) + paid,
      label: r.discount_label || null,
      reason: r.discount_reason || null,
      by: r.discount_by || null,
      ticket_number: r.ticket_number,
      payment_method: r.payment_method,
      at: utcIso(r.created_at)
    };
  });
  return out;
}

module.exports = { discountsByQueueId };

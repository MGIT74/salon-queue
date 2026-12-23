// Ticket Z et période en cours : « par coiffeur » = celui qui a FAIT chaque ligne, pas celui qui encaisse le ticket.
// (Valleiry, Z065 : le ticket entier allait à la bulle active au moment du paiement.) Vrai serveur (3999).
const { zTotalsByBarber } = require('../../src/lib/lineAttribution');
const { execSync } = require('child_process');
const sql = (q) => execSync('mariadb -uroot salonq -N', { input: q }).toString().trim();
const BASE = 'http://127.0.0.1:3999';
const H = (as) => Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, as ? { 'X-Acting-As-Barber-Id': as } : {});
const api = async (m, p, body, h) => { const r = await fetch(BASE + p, { method: m, headers: h || H(), body: body ? JSON.stringify(body) : undefined }); let j = {}; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + x + ']')); };
const L = (n, p, b) => ({ item_type: 'service', item_id: 'sv1', item_name: n, unit_price_cents: p, quantity: 1, barber_id: b });
const sale = (items, as, extra) => api('POST', '/api/sales', Object.assign({ payment_method: 'cb', items }, extra), H(as));
const sum = (o) => Object.values(o).reduce((t, b) => t + b.total_cents, 0);
(async () => {
  console.log('\n[A] Calcul');
  let z = zTotalsByBarber([{ id: 'x', barber_id: 'b1', barber_name: 'A', total_price_cents: 900 }, { id: 'y', barber_id: null, total_price_cents: 100 }],
    [{ sale_id: 'x', barber_id: 'b2', barber_name: 'B', unit_price_cents: 200, quantity: 2 }]);
  check('écart ou vente sans lignes : jamais perdu', z.b2.total_cents === 400 && z.b1.total_cents === 500 && z._none.total_cents === 100 && sum(z) === 1000, JSON.stringify(z));

  console.log('\n[B] Ventes, période en cours, clôture');
  // Période vierge : clôture fictive « à l'instant », caisse rouverte juste après.
  sql("DELETE FROM cash_closings WHERE salon_id='s1'; INSERT INTO cash_closings (id, salon_id, period_end, total_cents, sales_count, breakdown_json, z_number) VALUES ('t206-z','s1',UTC_TIMESTAMP(),0,0,'{}',1)");
  sql("REPLACE INTO settings (salon_id, settings.key, value) VALUES ('s1','caisse_force_reopen_at','" + new Date(Date.now() + 1000).toISOString() + "')");
  await new Promise((r) => setTimeout(r, 1500));
  const rs = [
    await sale([L('Coupe', 3000, 'b2')], 'b2'),
    await sale([L('Coupe', 3000, 'b2')], 'b1'),                               // Bob coiffe, bulle Alice
    await sale([L('Coupe', 2000, 'b2')], null),                               // aucune bulle
    await sale([L('Enfant', 1500, 'b1'), L('Enfant', 1500, 'b2')], 'b1'),     // ticket partagé
    await sale([L('Coupe', 1000, null)], 'b1'),                               // ligne sans coiffeur
    await sale([Object.assign(L('Coupe', 1800, 'b2'), { original_price_cents: 2000 })], 'b1', { discount: { reason: 'test', label: '-10 %' } })
  ];
  check('ventes enregistrées', rs.every((r) => r.status === 200), JSON.stringify(rs.map((r) => r.body.error || r.status)));
  const cur = await api('GET', '/api/owner/caisse/current-period');
  const cb = cur.body.by_barber || {};
  check('période en cours : Bob 113 €, Alice 25 €', cb.Bob && cb.Bob.total_cents === 11300 && cb.Alice && cb.Alice.total_cents === 2500, JSON.stringify(cb));
  const c = await api('POST', '/api/owner/caisse/close', { starting_cash_cents: 0, closed_by_barber_id: 'b1' });
  const d = (await api('GET', '/api/owner/caisse/closings/' + (c.body.id || (c.body.closing || {}).id))).body;
  const bb = d.by_barber || {};
  check('ticket Z : Bob 113 € (remise déduite)', bb.b2 && bb.b2.total_cents === 11300, JSON.stringify(bb));
  check('ticket Z : Alice 25 € seulement', bb.b1 && bb.b1.total_cents === 2500, JSON.stringify(bb));
  check('nombre de tickets : 5 pour Bob, 2 pour Alice (le partagé compte chez chacun)', bb.b2 && bb.b2.count === 5 && bb.b1.count === 2, JSON.stringify(bb));
  check('somme des coiffeurs = total du Z = paiements', sum(bb) === d.total_cents && d.total_cents === 13800 && d.breakdown.cb === 13800 && d.sales_count === 6, JSON.stringify(d.breakdown) + d.total_cents);
  sql("DELETE FROM sales WHERE salon_id='s1' AND created_at > (SELECT period_end FROM cash_closings WHERE id='t206-z')");
  sql("DELETE FROM cash_closings WHERE salon_id='s1'; DELETE FROM settings WHERE salon_id='s1' AND settings.key='caisse_force_reopen_at'");
  console.log('\n' + pass + ' OK, ' + fail + ' ECHEC'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

// Caisse : client payé d'AVANCE (prestation + supplément), coupe terminée -> plus rien à encaisser.
// Bug réel (Valleiry, « Cire épilation (oreilles/pommettes/nez) ») : la vente coupait l'identifiant du supplément
// à 36 caractères (« cire_epilation_oreilles_pommettes_nez » en a 37) ; le calcul du reste à payer ne le
// reconnaissait plus et redemandait 5 € alors que tout était payé. Vérifie aussi la réparation des anciennes ventes
// (au démarrage du serveur). Vrai serveur (port 3999).
const { execSync } = require('child_process');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb --default-character-set=utf8mb4 -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const H = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const api = async (method, p, body) => { const r = await fetch(BASE + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 240) + ']' : '')); };
const LONG = 'cire_epilation_oreilles_pommettes_nez';   // 37 caractères

(async () => {
  const clean = () => sql(`DELETE FROM queue WHERE id IN ('t204-q1','t204-q2'); DELETE FROM sales WHERE queue_id IN ('t204-q1','t204-q2'); DELETE FROM extras WHERE id = '${LONG}';`);
  clean();
  sql(`INSERT INTO extras (id, salon_id, name, duration_min, price_cents, active) VALUES ('${LONG}', 's1', 'Cire épilation (oreilles/pommettes/nez)', 5, 500, 1)`);
  sql(`INSERT INTO queue (id,salon_id,client_name,barber_id,service_id,status,checkin_at) VALUES ('t204-q1','s1','Vale 204','b1','sv1','waiting',UTC_TIMESTAMP());
       INSERT INTO queue_extras (queue_id, extra_id) VALUES ('t204-q1','${LONG}')`);
  const svcPrice = Number(sql("SELECT price_cents FROM services WHERE id='sv1'"));
  let r = await api('POST', '/api/sales', { payment_method: 'especes', queue_id: 't204-q1', items: [
    { item_type: 'service', item_id: 'sv1', item_name: 'Coupe', unit_price_cents: svcPrice, quantity: 1, barber_id: 'b1' },
    { item_type: 'extra', item_id: LONG, item_name: 'Cire épilation (oreilles/pommettes/nez)', unit_price_cents: 500, quantity: 1, barber_id: 'b1' }] });
  check('paiement d\'avance enregistré', r.status === 200 && sql("SELECT prepaid_at IS NOT NULL FROM queue WHERE id='t204-q1'") === '1', JSON.stringify(r.body).slice(0, 160));
  check('la vente garde l\'identifiant complet du supplément (37 caractères)', sql(`SELECT item_id FROM sale_items WHERE sale_id='${r.body.sale && r.body.sale.id}' AND item_type='extra'`) === LONG);
  sql("UPDATE queue SET status='done', start_at=UTC_TIMESTAMP() - INTERVAL 30 MINUTE, end_at=UTC_TIMESTAMP() WHERE id='t204-q1'");
  r = await api('GET', '/api/queue/pending-payment');
  const items = r.body.items || r.body.pending || r.body.queue || [];
  check('coupe terminée : aucun « reste à payer », le client n\'est plus dans « À encaisser »', Array.isArray(items) && !items.some((q) => q.id === 't204-q1'), JSON.stringify(items.find((q) => q.id === 't204-q1') || '').slice(0, 200));
  check('passage soldé', sql("SELECT balance_paid_at IS NOT NULL FROM queue WHERE id='t204-q1'") === '1');

  // Ancienne vente (avant la correction) : identifiant coupé à 36 -> réparé au démarrage (schéma).
  sql(`INSERT INTO queue (id,salon_id,client_name,barber_id,service_id,status,checkin_at,start_at,end_at,paid_at,prepaid_at) VALUES ('t204-q2','s1','Ancien 204','b1','sv1','done',UTC_TIMESTAMP(),UTC_TIMESTAMP(),UTC_TIMESTAMP(),NOW(),NOW());
       INSERT INTO queue_extras (queue_id, extra_id) VALUES ('t204-q2','${LONG}');
       INSERT INTO sales (id,salon_id,barber_id,payment_method,total_price_cents,queue_id,ticket_number) VALUES ('t204-s2','s1','b1','especes',${svcPrice + 500},'t204-q2',999204);
       INSERT INTO sale_items (id,sale_id,item_type,item_id,item_name,unit_price_cents,quantity,barber_id) VALUES (UUID(),'t204-s2','service','sv1','Coupe',${svcPrice},1,'b1'),(UUID(),'t204-s2','extra','${LONG.slice(0, 36)}','Cire',500,1,'b1')`);
  const before = await api('GET', '/api/queue/pending-payment');
  const b4 = (before.body.items || before.body.pending || before.body.queue || []).find((q) => q.id === 't204-q2');
  check('ancienne vente coupée : le faux « reste à payer » de 5 € se reproduit (avant réparation)', b4 && b4.balance_due_cents === 500, JSON.stringify(b4 || '').slice(0, 160));
  sql("UPDATE queue SET balance_paid_at = NULL WHERE id='t204-q2'");
  execSync('node -e "require(\'./scripts/apply-schema\').applySchema({ attempts: 1 }).then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); })"', { cwd: __dirname + '/../..', env: Object.assign({}, process.env, { DB_HOST: '127.0.0.1', DB_USER: 'sq', DB_PASSWORD: 'sqpass', DB_NAME: 'salonq' }), stdio: 'pipe' });
  check('réparation au démarrage : identifiant complet remis sur l\'ancienne vente', sql("SELECT item_id FROM sale_items WHERE sale_id='t204-s2' AND item_type='extra'") === LONG);
  const after = await api('GET', '/api/queue/pending-payment');
  check('après réparation : plus de reste à payer pour l\'ancien client', !(after.body.items || after.body.pending || after.body.queue || []).some((q) => q.id === 't204-q2'));

  clean();
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

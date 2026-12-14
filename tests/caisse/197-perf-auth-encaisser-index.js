// Performance (test de charge 100 salons), corrections SANS changement de résultat :
//  1) écrans coiffeur : plus de calcul scrypt quand aucun mot de passe admin n'est envoyé ; mot de passe admin
//     BON retenu 5 min (un changement de mot de passe le révoque immédiatement) ;
//  2) « À encaisser » : même liste, lue sans parcourir tout l'historique (UNION indexée au lieu d'un « OU ») ;
//  4) index combinés « salon + … » présents et utilisés.
// Vraie base + vrai serveur (port 3999).
const { execSync } = require('child_process');
const path = require('path');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 200) + ']' : '')); };
const ALICE = { 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const get = async (p, h) => { const r = await fetch(BASE + p, { headers: h }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };

(async () => {
  console.log('\n[2] « À encaisser » : exactement la même liste');
  sql("DELETE FROM queue WHERE id LIKE 't197-%'");
  const rows = [
    ['t197-unpaid', 'done', 'NULL', 'NULL', 'NULL', true],                                      // terminé, pas payé -> affiché
    ['t197-paid', 'done', 'UTC_TIMESTAMP()', 'NULL', 'NULL', false],                             // payé -> caché
    ['t197-prepaid-rest', 'done', 'UTC_TIMESTAMP()', 'UTC_TIMESTAMP()', 'NULL', true],           // payé d'avance, reste à traiter -> affiché
    ['t197-prepaid-done', 'done', 'UTC_TIMESTAMP()', 'UTC_TIMESTAMP()', 'UTC_TIMESTAMP()', false], // payé d'avance, reste traité -> caché
    ['t197-prepaid-nopay', 'done', 'NULL', 'UTC_TIMESTAMP()', 'NULL', true],                     // dans les DEUX branches -> une seule fois
    ['t197-waiting', 'waiting', 'NULL', 'NULL', 'NULL', false],                                  // pas terminé -> caché
  ];
  for (const [id, st, paid, pre, bal] of rows) {
    sql(`INSERT INTO queue (id, salon_id, client_name, service_id, barber_id, status, checkin_at, end_at, total_duration_min, total_price_cents, paid_at, prepaid_at, balance_paid_at)
         VALUES ('${id}','s1','T197 ${id}','sv1','b1','${st}', UTC_TIMESTAMP(), UTC_TIMESTAMP(), 30, 1500, ${paid}, ${pre}, ${bal})`);
  }
  const r = await get('/api/queue/pending-payment?all=1', ALICE);
  const got = (r.body && r.body.items || []).map((x) => x.id).filter((id) => id.startsWith('t197-')).sort();
  const want = rows.filter((x) => x[5]).map((x) => x[0]).sort();
  check('mêmes passages qu\'avant (non payés + reste à payer), chacun une fois', JSON.stringify(got) === JSON.stringify(want), got.join(','));
  // Comparaison avec l'ANCIENNE requête (« OU ») sur toute la base du salon.
  const oldIds = sql("SELECT id FROM queue WHERE salon_id='s1' AND status IN ('done') AND (paid_at IS NULL OR (prepaid_at IS NOT NULL AND balance_paid_at IS NULL)) ORDER BY id").split('\n').filter(Boolean);
  const newIds = sql("SELECT id FROM (SELECT id FROM queue WHERE salon_id='s1' AND status IN ('done') AND paid_at IS NULL UNION SELECT id FROM queue WHERE salon_id='s1' AND status IN ('done') AND prepaid_at IS NOT NULL AND balance_paid_at IS NULL) x ORDER BY id").split('\n').filter(Boolean);
  check('ancienne et nouvelle requête : résultat identique sur tout le salon', JSON.stringify(oldIds) === JSON.stringify(newIds), oldIds.length + ' / ' + newIds.length);
  sql("DELETE FROM queue WHERE id LIKE 't197-%'");

  console.log('\n[1] Mot de passe admin / PIN coiffeur');
  let x = await get('/api/queue/pending-payment', ALICE);
  check('coiffeur sans mot de passe admin : accepté (PIN)', x.status === 200, x.status);
  x = await get('/api/queue/pending-payment', Object.assign({ 'X-Admin-Password': 'mauvais' }, ALICE));
  check('mauvais mot de passe admin + bon PIN : accepté par le PIN (comme avant)', x.status === 200, x.status);
  x = await get('/api/queue/pending-payment', { 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '9999' });
  check('mauvais PIN, sans mot de passe : refusé', x.status === 401 || x.status === 403, x.status);
  const ADMIN = { 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpw' };
  x = await get('/api/queue/stats/today', ADMIN);
  check('admin, bon mot de passe : accepté', x.status === 200, x.status);
  let t = Date.now(); for (let i = 0; i < 10; i++) await get('/api/queue/stats/today', ADMIN); const avg = (Date.now() - t) / 10;
  check('appels suivants : mot de passe retenu (plus de calcul à chaque fois)', avg < 30, avg.toFixed(1) + ' ms en moyenne');
  x = await get('/api/queue/stats/today', { 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpwX' });
  check('mauvais mot de passe admin : refusé', x.status === 401 || x.status === 403, x.status);
  const owner = sql("SELECT owner_id FROM salons WHERE id='s1'");
  const oldHash = sql(`SELECT IFNULL(password_hash,'') FROM owners WHERE id='${owner}'`);
  const oldPlain = sql(`SELECT IFNULL(admin_password,'') FROM owners WHERE id='${owner}'`);
  const { hashPassword } = require(path.join(__dirname, '../../src/lib/password'));
  try {
    const h = await hashPassword('nouveaupw');
    sql(`UPDATE owners SET password_hash='${h}' WHERE id='${owner}'`);
    await new Promise((r2) => setTimeout(r2, 300));
    x = await get('/api/queue/stats/today', ADMIN);
    check('mot de passe changé : l\'ancien est refusé immédiatement (malgré le cache)', x.status === 401 || x.status === 403, x.status);
    x = await get('/api/queue/stats/today', { 'X-Salon-Slug': 'test', 'X-Admin-Password': 'nouveaupw' });
    check('le nouveau est accepté', x.status === 200, x.status);
  } finally {
    sql(`UPDATE owners SET password_hash=${oldHash ? `'${oldHash}'` : 'NULL'}, admin_password=${oldPlain ? `'${oldPlain}'` : 'NULL'} WHERE id='${owner}'`);
  }

  console.log('\n[4] Index');
  const idx = sql("SELECT CONCAT(table_name,'.',index_name) FROM information_schema.statistics WHERE table_schema=DATABASE() AND index_name IN ('idx_queue_salon_status','idx_queue_salon_taken','idx_queue_salon_status_paid','idx_queue_salon_status_prepaid','idx_sales_salon_created','idx_appointments_salon_sched') GROUP BY table_name, index_name").split('\n').filter(Boolean);
  check('6 index combinés présents', idx.length === 6, idx.join(' '));
  const ex = sql("EXPLAIN SELECT * FROM queue WHERE salon_id='s1' AND status IN ('done') AND paid_at IS NULL");
  check('« À encaisser » utilise un index salon + statut', /idx_queue_salon_status/.test(ex), ex.replace(/\s+/g, ' ').slice(0, 160));

  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

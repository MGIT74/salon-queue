// Performance, sans changement de résultat :
//  3) la file n'est réécrite en base QUE si une valeur change (avant : une écriture par client à chaque lecture,
//     toutes les 4 s par écran) ;
//  6) suppléments / produits choisis : seulement ceux des passages affichés (avant : tout l'historique du salon).
// Vraie base + vrai serveur (port 3999).
const { execSync } = require('child_process');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 200) + ']' : '')); };
const H = { 'X-Salon-Slug': 'test' };
const get = async (p) => (await fetch(BASE + p, { headers: H })).json();
const updates = () => Number(sql("SHOW GLOBAL STATUS LIKE 'Com_update'").split('\t')[1]);
const ins = (id, st, mins) => sql(`INSERT INTO queue (id, salon_id, client_name, service_id, barber_id, status, checkin_at, start_at, end_at, total_duration_min, total_price_cents, paid_at)
  VALUES ('${id}','s1','T198 ${id}','sv1','b1','${st}', UTC_TIMESTAMP() - INTERVAL ${mins} MINUTE, ${st === 'waiting' ? 'NULL' : `UTC_TIMESTAMP() - INTERVAL ${mins} MINUTE`}, ${st === 'done' ? 'UTC_TIMESTAMP()' : 'NULL'}, 0, 0, ${st === 'done' ? 'UTC_TIMESTAMP()' : 'NULL'})`);

(async () => {
  const clean = () => { sql("DELETE FROM queue_extras WHERE queue_id LIKE 't198-%'; DELETE FROM queue_products WHERE queue_id LIKE 't198-%'; DELETE FROM queue WHERE id LIKE 't198-%'; DELETE FROM extras WHERE id='t198-ext';"); };
  clean();
  sql("DELETE FROM queue WHERE salon_id='s1' AND status IN ('waiting','in_progress')");
  sql("INSERT INTO extras (id, salon_id, name, duration_min, price_cents) VALUES ('t198-ext','s1','T198 Contours',5,300)");
  try {
    const svc = sql("SELECT CONCAT(price_cents,'/',duration_min) FROM services WHERE id='sv1'").split('/').map(Number);
    ins('t198-a', 'waiting', 20); ins('t198-b', 'waiting', 10);
    ins('t198-old', 'done', 120);    // passage terminé AUJOURD'HUI, avec supplément et produit
    ins('t198-4j', 'done', 6000);    // passage d'il y a 4 jours (historique)
    sql("INSERT INTO queue_extras (queue_id, extra_id) VALUES ('t198-a','t198-ext'), ('t198-old','t198-ext')");
    sql("INSERT INTO queue_products (queue_id, product_id, quantity) VALUES ('t198-a','p1',2), ('t198-old','p1',1)");

    await new Promise((r) => setTimeout(r, 1600));   // écritures directes en base : partage de 1,5 s entre écrans
    console.log('\n[6] Suppléments et produits');
    let q = await get('/api/queue');
    const a = (q.queue || q.items || q).find ? (q.queue || q.items || q).find((r) => r.id === 't198-a') : null;
    const list = q.queue || q.items || q;
    check('le supplément du client est affiché', a && a.extras.some((e) => e.id === 't198-ext'), a && JSON.stringify(a.extras.map((e) => e.id)));
    check('le produit choisi d\'avance est affiché (quantité 2)', a && a.products.some((p) => p.id === 'p1' && p.quantity === 2));
    check('total = prestation + supplément', a && a.total_price_cents === svc[0] + 300 && a.total_duration_min === svc[1] + 5, a && a.total_price_cents + ' / ' + a.total_duration_min);
    check('client sans supplément : aucun supplément ni produit', (list.find((r) => r.id === 't198-b') || {}).extras.length === 0);
    check('jamais de champ interne dans la réponse', !JSON.stringify(q).includes('_stored'));
    const qd = await get('/api/queue?include_done=1');
    const old = (qd.queue || qd.items || qd).find((r) => r.id === 't198-old');
    check('frise de l\'agenda (avec les terminés) : supplément du passage terminé du jour toujours là', old && old.extras.some((e) => e.id === 't198-ext') && old.products.length === 1);
    check('frise de l\'agenda : les terminés des jours passés ne sont plus renvoyés (avant : tout l\'historique)', !(qd.queue || qd.items || qd).some((r) => r.id === 't198-4j'));

    console.log('\n[3] Écritures en base');
    check('totaux enregistrés après la 1re lecture', sql("SELECT CONCAT(total_price_cents,'/',total_duration_min,'/',queue_position) FROM queue WHERE id='t198-a'") === `${svc[0] + 300}/${svc[1] + 5}/1`);
    await get('/api/queue');
    const u0 = updates();
    for (let i = 0; i < 5; i++) await get('/api/queue');
    const du = updates() - u0;
    check('5 lectures sans changement : aucune écriture (avant : 2 par lecture)', du === 0, du + ' écriture(s)');
    ins('t198-c', 'waiting', 1);
    await new Promise((r) => setTimeout(r, 1600));   // écriture directe en base (pas par l'API) : partage de 1,5 s
    await get('/api/queue');
    check('nouveau client : sa position est enregistrée', sql("SELECT queue_position FROM queue WHERE id='t198-c'") === '3');
    sql("UPDATE queue SET status='cancelled' WHERE id='t198-a'");
    await new Promise((r) => setTimeout(r, 1600));
    q = await get('/api/queue');
    const pos = sql("SELECT CONCAT(queue_position) FROM queue WHERE id IN ('t198-b','t198-c') ORDER BY queue_position").split('\n').join(',');
    check('un client part : les suivants remontent (positions 1 et 2 en base)', pos === '1,2', pos);
    const shown = (q.queue || q.items || q).filter((r) => r.id.startsWith('t198-')).map((r) => r.id + ':' + r.position).join(',');
    check('et à l\'écran', shown === 't198-b:1,t198-c:2', shown);
  } finally {
    clean();
  }
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

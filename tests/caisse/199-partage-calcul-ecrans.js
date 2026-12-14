// Calcul partagé 1,5 s entre les écrans d'un même salon (file + liste des coiffeurs), sans jamais montrer un état
// plus ancien que la dernière action : toute écriture du salon vide le partage.
// Vraie base + vrai serveur (port 3999).
const { execSync } = require('child_process');
const path = require('path');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 200) + ']' : '')); };
const PUB = { 'X-Salon-Slug': 'test', 'Content-Type': 'application/json', 'X-Forwarded-For': '10.199.' + Math.floor(Math.random() * 250) + '.' + Math.floor(Math.random() * 250) };
const ADMIN = Object.assign({ 'X-Admin-Password': 'adminpw' }, PUB);
const selects = () => Number(sql("SHOW GLOBAL STATUS LIKE 'Com_select'").split('\t')[1]);
const getQ = async (h) => (await (await fetch(BASE + '/api/queue', { headers: h || PUB })).json()).queue;

(async () => {
  sql("DELETE FROM queue WHERE salon_id='s1' AND status IN ('waiting','in_progress')");
  const oldName = sql("SELECT name FROM barbers WHERE id='b1'");
  try {
    console.log('\n[1] Partage du calcul');
    await getQ(); await sleep(1700);
    let s0 = selects(); await getQ(); const one = selects() - s0;
    s0 = selects(); await Promise.all([getQ(), getQ(), getQ(), getQ(), getQ()]); const five = selects() - s0;
    check('5 écrans en même temps : un seul calcul (≈ autant de requêtes SQL qu\'un seul)', five <= one + 6, `1 écran : ${one} requêtes, 5 écrans : ${five}`);
    await sleep(1700);
    s0 = selects(); await getQ(); const again = selects() - s0;
    check('après 1,5 s : recalculé (le temps d\'attente reste à jour)', again >= one - 2, again);
    s0 = selects(); await fetch(BASE + '/api/barbers', { headers: PUB }); await sleep(1700);
    await fetch(BASE + '/api/barbers', { headers: PUB }); const b1 = selects() - s0;
    s0 = selects(); await Promise.all([1, 2, 3, 4].map(() => fetch(BASE + '/api/barbers', { headers: PUB }))); const b4 = selects() - s0;
    check('liste des coiffeurs : partagée aussi', b4 <= b1 / 2 + 6, `${b1} -> ${b4}`);

    console.log('\n[2] Jamais plus ancien que la dernière action');
    await getQ();   // partage rempli
    const r = await fetch(BASE + '/api/queue/checkin', { method: 'POST', headers: PUB, body: JSON.stringify({ client_name: 'T199 Partage', service_id: 'sv1' }) });
    const j = await r.json();
    const q = await getQ();
    check('client inscrit à la borne : visible IMMÉDIATEMENT par les autres écrans', r.status === 200 && q.some((x) => x.id === j.entry.id), r.status);
    await getQ();
    await fetch(BASE + '/api/barbers/b1', { method: 'PUT', headers: ADMIN, body: JSON.stringify({ name: 'Alice T199' }) });
    const bl = (await (await fetch(BASE + '/api/barbers', { headers: PUB })).json()).items;
    check('coiffeur renommé : nouveau nom visible immédiatement', bl.some((b) => b.id === 'b1' && b.name === 'Alice T199'), bl.map((b) => b.name).join(','));
    await fetch(BASE + '/api/queue/' + j.entry.id + '/cancel', { method: 'POST', headers: ADMIN, body: '{}' });
    const q2 = await getQ();
    check('client retiré : disparaît immédiatement', !q2.some((x) => x.id === j.entry.id));

    console.log('\n[3] Confidentialité conservée');
    sql(`UPDATE queue SET email='t199@x.test', phone='0611111199' WHERE client_name='T199 Partage'`);
    const r3 = await fetch(BASE + '/api/queue/checkin', { method: 'POST', headers: PUB, body: JSON.stringify({ client_name: 'T199 Contact', email: 't199b@x.test', phone: '0611111198', service_id: 'sv1' }) });
    const id3 = (await r3.json()).entry.id;
    const adm = await getQ(ADMIN); const pub = await getQ(PUB);
    check('admin : voit email/téléphone', (adm.find((x) => x.id === id3) || {}).email === 't199b@x.test');
    check('borne (même partage) : sans email ni téléphone', pub.find((x) => x.id === id3) && !('email' in pub.find((x) => x.id === id3)) && !('phone' in pub.find((x) => x.id === id3)));
  } finally {
    sql(`UPDATE barbers SET name='${oldName.replace(/'/g, "''")}' WHERE id='b1'`);
    sql("DELETE FROM queue WHERE client_name LIKE 'T199%'");
  }
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

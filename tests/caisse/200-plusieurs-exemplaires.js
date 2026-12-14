// Mode plusieurs exemplaires (WEB_WORKERS=2) : l'app utilise plusieurs processeurs.
//  - la base est préparée une seule fois, les tâches automatiques ne tournent que dans UN exemplaire ;
//  - une action traitée par un exemplaire est visible immédiatement depuis l'autre (partage des écrans vidé partout) ;
//  - un exemplaire qui s'arrête est relancé ; l'arrêt du serveur arrête tout.
// Lance son propre serveur (port 3998) sur la base de test.
const { spawn, execSync } = require('child_process');
const path = require('path');
const http = require('http');
const PORT = 3998, BASE = 'http://127.0.0.1:' + PORT;
const sql = (q) => execSync(`mariadb -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 220) + ']' : '')); };
// Nouvelle connexion à chaque requête (pas de keep-alive) : les requêtes se répartissent entre les exemplaires.
function req(method, p, headers, body) {
  return new Promise((resolve) => {
    const r = http.request(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json', Connection: 'close' }, headers), agent: false }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) {} resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', () => resolve({ status: 0 }));
    if (body) r.write(JSON.stringify(body)); r.end();
  });
}

(async () => {
  const env = Object.assign({}, process.env, {
    DB_HOST: process.env.DB_HOST || '127.0.0.1', DB_USER: process.env.DB_USER || 'sq', DB_PASSWORD: process.env.DB_PASSWORD || 'sqpass', DB_NAME: process.env.DB_NAME || 'salonq',
    SETTINGS_ENCRYPTION_KEY: process.env.SETTINGS_ENCRYPTION_KEY || 'testkeytestkeytestkeytestkey123456', PORT: String(PORT), WEB_WORKERS: '2'
  });
  let log = '';
  const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '../..'), env });
  srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
  try {
    for (let i = 0; i < 60; i++) { if ((log.match(/Serveur démarré/g) || []).length >= 2) break; await sleep(500); }
    console.log('\n[1] Démarrage');
    check('2 exemplaires démarrés', (log.match(/Serveur démarré/g) || []).length === 2, (log.match(/Serveur démarré/g) || []).length);
    check('base préparée une seule fois', (log.match(/\[schema\]/g) || []).length === 1, (log.match(/\[schema\]/g) || []).length);
    check('tâches automatiques lancées dans UN seul exemplaire', (log.match(/\[notify\] job démarré/g) || []).length === 1, (log.match(/\[notify\] job démarré/g) || []).length);
    const pids = new Set();
    for (let i = 0; i < 20; i++) { const r = await req('GET', '/healthz'); if (r.body) pids.add(r.body.uptime > 0); }
    check('le serveur répond', pids.size > 0);

    console.log('\n[2] Une action est visible tout de suite depuis l\'autre exemplaire');
    sql("DELETE FROM queue WHERE client_name LIKE 'T200%'");
    let okAll = true;
    for (let k = 0; k < 6; k++) {
      await Promise.all([1, 2, 3, 4].map(() => req('GET', '/api/queue', { 'X-Salon-Slug': 'test' })));   // remplit le partage des 2 exemplaires
      const r = await req('POST', '/api/queue/checkin', { 'X-Salon-Slug': 'test', 'X-Forwarded-For': '10.200.0.' + (k + 1) }, { client_name: 'T200 Client ' + k, service_id: 'sv1' });
      const reads = await Promise.all([1, 2, 3, 4, 5, 6].map(() => req('GET', '/api/queue', { 'X-Salon-Slug': 'test' })));
      if (!(r.status === 200 && reads.every((x) => x.body && x.body.queue.some((q) => q.id === r.body.entry.id)))) okAll = false;
    }
    check('6 inscriptions : chacune visible par toutes les lectures suivantes (12 connexions réparties)', okAll);

    console.log('\n[3] Robustesse');
    const workers = execSync(`pgrep -P ${srv.pid}`).toString().trim().split('\n').filter(Boolean);
    check('2 processus exemplaires', workers.length === 2, workers.join(','));
    process.kill(Number(workers[1]), 'SIGKILL');
    for (let i = 0; i < 30; i++) { await sleep(300); if (execSync(`pgrep -P ${srv.pid} || true`).toString().trim().split('\n').filter(Boolean).length === 2 && /relancé/.test(log)) break; }
    await sleep(1500);
    const after = execSync(`pgrep -P ${srv.pid} || true`).toString().trim().split('\n').filter(Boolean);
    check('exemplaire arrêté brutalement : relancé', after.length === 2 && /relancé/.test(log), after.join(','));
    const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => req('GET', '/api/barbers', { 'X-Salon-Slug': 'test' })));
    check('le service continue', rs.every((x) => x.status === 200), rs.map((x) => x.status).join(','));
    check('toujours UNE seule exécution des tâches automatiques', (log.match(/\[notify\] job démarré/g) || []).length <= 2 && !/\[notify\] job démarré[\s\S]*\[notify\] job démarré[\s\S]*\[notify\] job démarré/.test(log));
  } finally {
    srv.kill('SIGTERM');
    await sleep(2500);
    let alive = '';
    try { alive = execSync(`pgrep -f "PORT=${PORT}" || true`).toString().trim(); } catch (e) {}
    const r = await req('GET', '/healthz');
    check('arrêt du serveur : tout s\'arrête', r.status === 0, r.status);
    sql("DELETE FROM queue WHERE client_name LIKE 'T200%'");
  }
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

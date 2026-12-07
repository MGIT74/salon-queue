// Paiement CB : la carte était débitée sur le terminal mais la caisse affichait une erreur et la vente n'était
// pas enregistrée (caisse faussée). Corrections :
//  1) mode « suivi » : la caisse lance la demande puis demande toutes les 2 s où elle en est (plus de coupure
//     d'une longue requête) ;
//  2) réponse « accepté » arrivée en retard : la vente est enregistrée quand même ;
//  3) bouton « Le client a payé sur le terminal » : vente enregistrée en carte SANS nouveau paiement, tracée.
// Vrai serveur (port 3999, TPE_CHARGE_WAIT_MS=4000) + faux pont + vraie caisse dans Chromium.
const { execSync } = require('child_process');
const path = require('path');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const H = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const api = async (method, p, body, headers = H) => { const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 220) + ']' : '')); };
let playwright = null;
try { playwright = require('/tmp/claude-0/pw/node_modules/playwright-core'); } catch (e) { try { playwright = require('playwright'); } catch (e2) {} }

(async () => {
  sql("DELETE FROM tpe_charge_jobs WHERE salon_id='s1'; DELETE FROM bridge_keys WHERE salon_id='s1'; DELETE FROM cash_closings WHERE salon_id='s1';");
  const key = (await api('POST', '/api/tpe/bridge-key', {})).body.key;
  const BH = { 'X-Bridge-Key': key, 'X-Salon-Slug': 'test', 'Content-Type': 'application/json' };
  const claim = async () => (await api('GET', '/api/tpe/bridge/charge-poll', null, BH)).body.jobs;
  const ack = (id, result, error) => api('POST', '/api/tpe/bridge/charge-ack', { job_id: id, result, error }, BH);

  console.log('\n[A] Mode suivi côté serveur');
  const t0 = Date.now();
  let r = await api('POST', '/api/tpe/charge', { amount_cents: 1500, async: true });
  check('réponse immédiate avec le numéro de la demande', r.status === 200 && r.body.job_id && Date.now() - t0 < 1500, JSON.stringify(r.body));
  const id = r.body.job_id;
  r = await api('GET', '/api/tpe/charge/' + id);
  check('état : en attente du pont', r.body.status === 'pending', JSON.stringify(r.body));
  const jobs = await claim();
  r = await api('GET', '/api/tpe/charge/' + id);
  check('pris par le pont : en cours sur le terminal', jobs.length === 1 && r.body.status === 'processing', JSON.stringify(r.body));
  await sleep(5000);   // plus long que l'ancienne attente du serveur (4 s ici, 110 s en prod)
  await ack(id, { success: true, authNumber: 'A1' });
  r = await api('GET', '/api/tpe/charge/' + id);
  check('le terminal accepte APRÈS l\'ancienne limite : résultat toujours lisible', r.body.status === 'done' && r.body.success === true && r.body.auth_number === 'A1', JSON.stringify(r.body));
  r = await api('POST', '/api/tpe/charge', { amount_cents: 900, async: true }); const id2 = r.body.job_id;
  await claim(); await ack(id2, null, 'Connexion TPE fermée sans réponse');
  r = await api('GET', '/api/tpe/charge/' + id2);
  check('pont sans réponse claire : failed + message', r.body.status === 'failed' && /fermée/.test(r.body.error), JSON.stringify(r.body));
  r = await api('POST', '/api/tpe/charge', { amount_cents: 800, async: true }); const id3 = r.body.job_id;
  sql(`UPDATE tpe_charge_jobs SET created_at = UTC_TIMESTAMP() - INTERVAL 3 MINUTE WHERE id='${id3}'`);
  r = await api('GET', '/api/tpe/charge/' + id3);
  check('jamais prise par le pont (> 2 min) : expired, aucun débit', r.body.status === 'expired', JSON.stringify(r.body));
  r = await api('GET', '/api/tpe/charge/inconnu', null, H);
  check('demande inconnue : 404', r.status === 404);
  r = await api('GET', '/api/tpe/charge/' + id, null, { 'X-Salon-Slug': 'test' });
  check('sans authentification : 401', r.status === 401);
  r = await api('POST', '/api/tpe/charge', { amount_cents: 700 });
  // ancienne caisse (pas de async) : toujours l'attente longue
  check('ancienne caisse (sans suivi) : comportement inchangé', r.status === 504, r.status);

  console.log('\n[B] Vente « payée sur le terminal » (validée à la main)');
  const item = [{ item_type: 'service', item_id: 'sv1', item_name: 'Coupe', unit_price_cents: 1500, quantity: 1 }];
  r = await api('POST', '/api/sales', { payment_method: 'cb', items: item, card_manual: true });
  const s1 = r.body.sale && r.body.sale.id;
  check('vente CB enregistrée, nom de qui a validé', r.status === 200 && sql(`SELECT card_manual_by FROM sales WHERE id='${s1}'`) === 'Alice', JSON.stringify(r.body).slice(0, 120));
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: item, card_manual: true });
  check('espèces : jamais marquée', sql(`SELECT IFNULL(card_manual_by,'NULL') FROM sales WHERE id='${r.body.sale.id}'`) === 'NULL');
  r = await api('POST', '/api/sales', { payment_method: 'cb', items: item });
  check('CB normale : pas marquée', sql(`SELECT IFNULL(card_manual_by,'NULL') FROM sales WHERE id='${r.body.sale.id}'`) === 'NULL');
  r = await api('GET', '/api/sales?today=1');
  check('historique : le marquage est renvoyé', (r.body.items || []).some((x) => x.id === s1 && x.card_manual_by === 'Alice'));

  if (!playwright) { console.log('  (Chromium indisponible : partie navigateur ignorée)'); }
  else {
    console.log('\n[C] Dans la vraie caisse');
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
    const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(BASE + '/caisse.html?salon=test'); await p.waitForTimeout(1000);
    for (const d of '1111') await p.click('#keypad [data-k="' + d + '"]').catch(() => {});
    await p.waitForTimeout(2500);
    const bridge = async (fn) => { for (let k = 0; k < 20; k++) { const j = await claim(); if (j.length) return fn(j[0]); await sleep(500); } return null; };
    const sell = async (price) => {
      await p.evaluate((pr) => { activeBarberId = 'b1'; ticket = [{ item_type: 'service', item_id: 'sv1', item_name: 'Coupe', unit_price_cents: pr, quantity: 1 }]; ticketQueueId = null; renderTicket(); }, price);
      await p.click('#pay-cb');
    };
    const sales = (price) => Number(sql(`SELECT COUNT(*) FROM sales WHERE salon_id='s1' AND total_price_cents=${price} AND created_at > UTC_TIMESTAMP() - INTERVAL 2 MINUTE`));
    const receiptOn = () => p.evaluate(() => document.getElementById('receipt-overlay').classList.contains('on'));
    const closeAll = () => p.evaluate(() => { document.getElementById('receipt-overlay').classList.remove('on'); document.getElementById('tpe-overlay').classList.remove('on'); });

    // C1 : le client met 8 s à payer (au-delà de l'attente de 4 s du serveur de test) -> vente enregistrée.
    await sell(1301);
    await bridge(async (j) => { await sleep(8000); await ack(j.id, { success: true }); });
    await p.waitForTimeout(3500);
    check('paiement lent accepté : vente enregistrée + reçu (avant : erreur)', sales(1301) === 1 && await receiptOn(), sales(1301));
    await closeAll();

    // C2 : réponse incertaine -> « Le client a payé sur le terminal ».
    await sell(1302);
    await bridge((j) => ack(j.id, null, 'Le TPE n\'a pas répondu à temps'));
    await p.waitForTimeout(3000);
    const btnVisible = await p.isVisible('#tpe-paid-btn');
    check('échec incertain : bouton « Le client a payé sur le terminal » affiché', btnVisible);
    check('aucune vente enregistrée tant qu\'on n\'a rien confirmé', sales(1302) === 0);
    await p.click('#tpe-paid-btn'); await p.waitForTimeout(300);
    await p.click('#modal-confirm-btn'); await p.waitForTimeout(2000);
    check('confirmé : vente CB enregistrée une fois, validée à la main par Alice', sales(1302) === 1 && sql("SELECT card_manual_by FROM sales WHERE total_price_cents=1302 ORDER BY created_at DESC LIMIT 1") === 'Alice');
    const jobsAfter = Number(sql("SELECT COUNT(*) FROM tpe_charge_jobs WHERE salon_id='s1' AND amount_cents=1302"));
    check('aucun nouveau paiement envoyé au terminal', jobsAfter === 1, jobsAfter);
    await closeAll();

    // C3 : la caisse rend la main (délai dépassé), le terminal accepte ENSUITE -> vente enregistrée automatiquement.
    await p.evaluate(() => { TPE_WATCH_MAX_MS = 3000; });
    await sell(1303);
    await bridge(async (j) => { await sleep(6000); await ack(j.id, { success: true }); });
    const failShown = await p.evaluate(() => document.getElementById('tpe-box').classList.contains('fail'));
    await p.waitForTimeout(3500);
    check('accepté en retard (écran d\'échec encore ouvert) : vente enregistrée automatiquement', sales(1303) === 1 && await receiptOn(), 'échec affiché avant : ' + failShown);
    await closeAll();

    // C4 : refus clair -> pas de vente, bouton de secours quand même disponible.
    await p.evaluate(() => { TPE_WATCH_MAX_MS = 240000; });
    await sell(1304);
    await bridge((j) => ack(j.id, { success: false, failureReason: 'Carte refusée' }));
    await p.waitForTimeout(3000);
    const msg = await p.textContent('#tpe-msg');
    check('carte refusée : message clair, aucune vente', /Carte refusée/.test(msg) && sales(1304) === 0, msg);
    await p.click('button[onclick="cancelTpePayment()"]');

    check('aucune erreur JavaScript', errs.length === 0, errs.join(' | '));
    await b.close();
  }
  sql("DELETE FROM sales WHERE salon_id='s1' AND total_price_cents IN (1500,1301,1302,1303,1304) AND created_at > UTC_TIMESTAMP() - INTERVAL 10 MINUTE; DELETE FROM tpe_charge_jobs WHERE salon_id='s1';");
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

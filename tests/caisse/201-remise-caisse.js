// Remise en caisse : bouton « Remise » (en % ou en €, sur tout le ticket / les prestations / une ligne, motif
// obligatoire, mot de passe admin au-delà du plafond du salon), prix remisé enregistré ligne par ligne avec son
// prix d'origine (TVA, chiffre par coiffeur et Z restent justes), affichée sur le reçu, dans l'historique de
// caisse, la clôture Z et les détails du client (tiroirs caisse / Mon poste / dashboard).
// Vrai serveur (port 3999) + vraie caisse dans Chromium.
const { execSync } = require('child_process');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb --default-character-set=utf8mb4 -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const H = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const HA = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpw' };
const api = async (method, p, body, headers = H) => { const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 240) + ']' : '')); };
let playwright = null;
try { playwright = require('/tmp/claude-0/pw/node_modules/playwright-core'); } catch (e) { try { playwright = require('playwright'); } catch (e2) {} }
const L = (name, price, orig, extra) => Object.assign({ item_type: 'service', item_id: null, item_name: name, unit_price_cents: price, quantity: 1 }, orig ? { original_price_cents: orig } : {}, extra || {});

(async () => {
  sql("DELETE FROM cash_closings WHERE salon_id='s1'; DELETE FROM settings WHERE salon_id='s1' AND settings.key='discount_admin_pct'; DELETE FROM queue WHERE id IN ('t201-q1','t201-q2');");
  const startSales = sql("SELECT COUNT(*) FROM sales WHERE salon_id='s1'");

  console.log('\n[A] Serveur : enregistrement et contrôles');
  let r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe 201', 1980, 2200), L('Cire 201', 1080, 1200, { item_type: 'product' })], discount: { label: '10 %', reason: 'Client fidèle' } });
  const s1 = r.body && r.body.sale && r.body.sale.id;
  check('vente remisée enregistrée : total = prix remisés', r.status === 200 && r.body.sale.total_price_cents === 3060, JSON.stringify(r.body).slice(0, 160));
  check('remise, libellé, motif et qui l\'a faite tracés', sql(`SELECT CONCAT(discount_cents,'|',discount_label,'|',discount_reason,'|',discount_by) FROM sales WHERE id='${s1}'`) === '340|10 %|Client fidèle|Alice');
  check('chaque ligne garde son prix d\'origine', sql(`SELECT GROUP_CONCAT(CONCAT(unit_price_cents,'/',original_price_cents) ORDER BY unit_price_cents) FROM sale_items WHERE sale_id='${s1}'`) === '1080/1200,1980/2200');
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe', 1980, 2200)] });
  check('sans motif : refusée', r.status === 400 && /motif/.test(r.body.error), JSON.stringify(r.body));
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe', 2300, 2200)], discount: { reason: 'x' } });
  check('prix d\'origine inférieur au prix encaissé : refusée', r.status === 400, JSON.stringify(r.body));
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe', 1500, 2000)], discount: { reason: 'x' }, gift: { recipient_name: 'A', recipient_phone: '0612345678', recipient_email: 'a@b.fr' }, barber_id: 'b1' });
  check('carte cadeau : pas de remise', r.status === 400 && /cadeau/.test(r.body.error), JSON.stringify(r.body));
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Recharge', 1500, 2000, { item_type: 'product', credit_barber_id: 'b2' })], discount: { reason: 'x' } });
  check('recharge de crédit coiffeur : pas de remise', r.status === 400 && /recharge/.test(r.body.error), JSON.stringify(r.body));
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe', 2000)], discount: { reason: 'x' } });
  check('sans remise réelle : vente normale, rien de tracé', r.status === 200 && sql(`SELECT CONCAT(discount_cents,'|',IFNULL(discount_reason,'NULL')) FROM sales WHERE id='${r.body.sale.id}'`) === '0|NULL');

  console.log('\n[B] Plafond sans mot de passe admin (20 % par défaut)');
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe 201b', 1000, 2000)], discount: { label: '50 %', reason: 'Famille / ami' } });
  check('coiffeur, 50 % sans validation : refusée (403)', r.status === 403 && r.body.admin_required === true, JSON.stringify(r.body));
  r = await api('POST', '/api/sales/discount-approval', { password: 'mauvais' });
  check('validation avec un mauvais mot de passe : refusée', r.status === 403);
  r = await api('POST', '/api/sales/discount-approval', { password: 'adminpw' });
  const token = r.body && r.body.token;
  check('bon mot de passe : jeton de validation (pas le mot de passe)', r.status === 200 && /^enc:v1:/.test(token || '') && !/adminpw/.test(token));
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe 201b', 1000, 2000)], discount: { label: '50 %', reason: 'Famille / ami', admin_token: token } });
  check('avec le jeton : acceptée, tracée « validé admin »', r.status === 200 && sql(`SELECT discount_by FROM sales WHERE id='${r.body.sale.id}'`) === 'Alice (validé admin)', JSON.stringify(r.body).slice(0, 120));
  const fake = token.slice(0, -4) + (token.slice(-4) === 'aaaa' ? 'bbbb' : 'aaaa');
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe', 1000, 2000)], discount: { reason: 'x', admin_token: fake } });
  check('jeton modifié : refusé', r.status === 403);
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe 201c', 1500, 2000)], discount: { reason: 'Geste commercial' } });
  check('25 % : refusée au-delà de 20 %', r.status === 403);
  r = await api('PUT', '/api/settings', { discount_admin_pct: 30 }, HA);
  r = await api('GET', '/api/settings/public', null, { 'X-Salon-Slug': 'test' });
  check('réglage du plafond : enregistré et renvoyé à la caisse', r.body.discount_admin_pct === 30, r.body.discount_admin_pct);
  r = await api('POST', '/api/sales', { payment_method: 'especes', items: [L('Coupe 201c', 1500, 2000)], discount: { reason: 'Geste commercial' } });
  check('plafond à 30 % : 25 % acceptée sans mot de passe', r.status === 200, JSON.stringify(r.body).slice(0, 120));
  r = await api('PUT', '/api/settings', { discount_admin_pct: 101 }, HA);
  check('plafond invalide (101) : refusé', r.status === 400);
  sql("DELETE FROM settings WHERE salon_id='s1' AND settings.key='discount_admin_pct'");
  r = await api('POST', '/api/sales', { payment_method: 'cb', items: [L('Coupe 201d', 1000, 2000)], discount: { label: '50 %', reason: 'Autre' } }, HA);
  check('session admin (mot de passe) : pas de plafond, tracé « l\'admin »', r.status === 200 && sql(`SELECT discount_by FROM sales WHERE id='${r.body.sale.id}'`) === "l'admin");

  console.log('\n[C] Historique, détails du client, clôture Z');
  r = await api('GET', '/api/sales?today=1');
  const h = (r.body.items || []).find((x) => x.id === s1);
  check('historique de caisse : remise + prix d\'origine des lignes renvoyés', h && h.discount_cents === 340 && h.discount_reason === 'Client fidèle' && h.items.every((it) => it.original_price_cents > it.unit_price_cents));
  sql("INSERT INTO queue (id,salon_id,client_name,email,barber_id,status,total_price_cents,checkin_at) VALUES ('t201-q1','s1','Karim 201','karim201@test.fr','b1','done',2200,UTC_TIMESTAMP() - INTERVAL 1 HOUR),('t201-q2','s1','Karim 201','karim201@test.fr','b1','done',1500,UTC_TIMESTAMP() - INTERVAL 30 DAY)");
  r = await api('POST', '/api/sales', { payment_method: 'cb', queue_id: 't201-q1', items: [L('Coupe + barbe', 1980, 2200)], discount: { label: '10 %', reason: 'Client fidèle' } });
  check('encaissement d\'un client de la file avec remise', r.status === 200, JSON.stringify(r.body).slice(0, 120));
  r = await api('GET', '/api/queue/t201-q1/client-history');
  const v1 = (r.body.items || []).find((x) => x.id === 't201-q1'), v2 = (r.body.items || []).find((x) => x.id === 't201-q2');
  check('détails du client : le passage remisé porte sa remise', v1 && v1.discount && v1.discount.discount_cents === 220 && v1.discount.original_cents === 2200 && v1.discount.paid_cents === 1980 && v1.discount.reason === 'Client fidèle' && v1.discount.by === 'Alice', JSON.stringify(v1 && v1.discount));
  check('un passage sans remise n\'en porte pas', v2 && !v2.discount);
  r = await api('GET', '/api/queue/client-history-by-contact?email=karim201@test.fr&name=Karim%20201');
  check('historique par contact (RDV à venir) : remise aussi', (r.body.items || []).some((x) => x.id === 't201-q1' && x.discount && x.discount.discount_cents === 220));
  r = await api('GET', '/api/queue/history?page=1&per_page=200', null, HA);
  check('liste Clients du dashboard : remise du passage', (r.body.items || []).some((x) => x.id === 't201-q1' && x.discount && x.discount.discount_cents === 220));
  r = await api('GET', '/api/owner/caisse/current-period');
  const d = r.body.discounts;
  check('période en cours : CA brut, remises, par personne', d && d.count >= 5 && d.gross_cents === r.body.total_cents + d.total_cents && d.by.Alice && d.by["l'admin"], JSON.stringify(d));
  r = await api('POST', '/api/owner/caisse/close', { starting_cash_cents: 0 });
  const zid = r.body.id;
  r = await api('GET', '/api/owner/caisse/closings/' + zid);
  check('ticket Z : section remises enregistrée', r.body.discounts && r.body.discounts.total_cents === d.total_cents && r.body.discounts.count === d.count, JSON.stringify(r.body.discounts));
  const zBefore = r.body;

  if (!playwright) { console.log('  (Chromium indisponible : partie navigateur ignorée)'); }
  else {
    console.log('\n[D] Dans la vraie caisse');
    sql("DELETE FROM cash_closings WHERE salon_id='s1'");   // la clôture ci-dessus verrouillerait la caisse
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
    const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(BASE + '/caisse.html?salon=test'); await p.waitForTimeout(1000);
    for (const dg of '1111') await p.click('#keypad [data-k="' + dg + '"]').catch(() => {});
    await p.waitForTimeout(2500);
    const setTicket = (lines) => p.evaluate((ls) => { activeBarberId = 'b1'; ticket = ls; ticketQueueId = null; ticketGroup = []; ticketMode = null; ticketDiscount = null; renderTicket(); }, lines);
    const CR = L('Crédit produits · Alice', 3000, null, { item_type: 'product', credit_barber_id: 'b1' });
    await setTicket([CR]);
    check('recharge de crédit seule : pas de bouton « Remise », « Espèces + CB » reste', !(await p.isVisible('#pay-discount')) && await p.isVisible('#pay-partage') && await p.isEnabled('#pay-partage'));
    await p.waitForTimeout(500); if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
    await p.evaluate(() => openDiscountModal());
    check('recharge seule : la fenêtre de remise ne s\'ouvre pas', !(await p.$('#dm-apply')));
    await setTicket([CR, L('Coupe', 2000)]);
    const mix = await p.evaluate(() => { const r = discountPlan({ mode: 'pct', value: 10, scope: 'all', reason: 'x' }); return r.per[0] === 0 && r.total === 200; });
    check('recharge + coupe : bouton visible, seule la coupe est remisée', mix && await p.isVisible('#pay-discount'));
    await setTicket([L('Coupe + barbe', 2200), L('Cire coiffante', 1200, null, { item_type: 'product' })]);
    check('bouton « Remise » actif avec un ticket', await p.isEnabled('#pay-discount'));
    await p.waitForTimeout(300);
    const lift = await p.evaluate(() => { const t = document.querySelector('#app-screen > .topbar').getBoundingClientRect().top, k = document.querySelector('#panel-caisse .ticket-panel').getBoundingClientRect().top; return Math.round(k - t); });
    check('« Ticket en cours » remonté au niveau du nom du salon', Math.abs(lift) <= 2, lift);
    check('bouton « Espèces + CB » (partager) avec icône', /Espèces \+ CB/.test(await p.textContent('#pay-partage')) && await p.evaluate(() => !!document.querySelector('#pay-partage svg')));
    await p.click('#pay-discount'); await p.waitForTimeout(400);
    await p.click('#dm-presets [data-preset="10"]');
    await p.click('#dm-reasons [data-reason="Client fidèle"]');
    const recap = await p.textContent('#dm-recap');
    check('fenêtre : récapitulatif avant / remise / nouveau total', /34,00/.test(recap) && /3,40/.test(recap) && /30,60/.test(recap), recap);
    await p.click('#dm-apply'); await p.waitForTimeout(500);
    check('ticket : total remisé', (await p.textContent('#ticket-total')).includes('30,60'));
    check('ticket : prix d\'origine barrés sur les lignes', await p.evaluate(() => document.querySelectorAll('#ticket-lines .line-price s').length === 2));
    const box = await p.textContent('#ticket-discount');
    check('ticket : bandeau remise (motif, qui, montant, sous-total)', /Remise 10 %/.test(box) && /Client fidèle/.test(box) && /Alice/.test(box) && /3,40/.test(box) && /34,00/.test(box), box);
    // changement de coiffeur puis retour : la remise suit le brouillon
    await p.evaluate(() => { selectActiveBarber('b2'); selectActiveBarber('b1'); });
    check('brouillon : la remise est retrouvée en revenant sur sa bulle', (await p.textContent('#ticket-total')).includes('30,60'));
    await p.click('#pay-especes'); await p.click('.cc-exact'); await p.click('.cc-go'); await p.waitForTimeout(2500);
    const sale = sql("SELECT CONCAT(total_price_cents,'|',discount_cents,'|',discount_label,'|',discount_reason,'|',discount_by) FROM sales WHERE salon_id='s1' ORDER BY created_at DESC, ticket_number DESC LIMIT 1");
    check('vente : 30,60 € dont 3,40 € de remise, tracée', sale === '3060|340|10 %|Client fidèle|Alice', sale);
    const rc = await p.textContent('#receipt-box');
    check('reçu : articles au prix d\'origine, sous-total puis remise', /22,00/.test(rc) && /Sous-total/.test(rc) && /Remise 10 % \(Client fidèle\)/.test(rc) && /-3,40/.test(rc) && /30,60/.test(rc), rc.replace(/\s+/g, ' ').slice(0, 300));
    const txt = await p.evaluate(() => buildReceiptText(currentReceiptCtx.lines, currentReceiptCtx.total, currentReceiptCtx.method, { cashCents: currentReceiptCtx.cashCents, discount: currentReceiptCtx.discount, whenDate: currentReceiptCtx.whenDate, ticketNumber: '1', salonName: 'S' }));
    check('reçu imprimé (texte) : sous-total et remise', /Sous-total\s+34,00/.test(txt) && /Remise 10 %/.test(txt) && /-3,40/.test(txt), txt);
    check('ticket vidé, remise retirée après la vente', await p.evaluate(() => ticket.length === 0 && ticketDiscount === null));
    await p.evaluate(() => document.getElementById('receipt-overlay').classList.remove('on'));

    // En euros, sur des quantités : le montant demandé est exact.
    await setTicket([L('Coupe', 1500, null, { quantity: 2 }), L('Barbe', 1000), L('Gel', 700, null, { item_type: 'product' })]);
    await p.click('#pay-discount'); await p.waitForTimeout(300);
    await p.click('#dm-mode [data-mode="eur"]');
    await p.fill('#dm-value', '5');
    await p.click('#dm-reasons [data-reason="Geste commercial"]');
    await p.click('#dm-apply'); await p.waitForTimeout(400);
    check('remise en € : 47,00 − 5,00 = 42,00 exactement', (await p.textContent('#ticket-total')).includes('42,00'), await p.textContent('#ticket-total'));
    // Prestations seulement
    await p.click('#pay-discount'); await p.waitForTimeout(300);
    await p.click('#dm-mode [data-mode="pct"]');
    await p.click('#dm-presets [data-preset="10"]');
    await p.click('#dm-scope [data-scope="services"]');
    await p.click('#dm-apply'); await p.waitForTimeout(400);
    check('prestations seulement : le produit n\'est pas remisé (40,00 − 4,00 + 7,00)', (await p.textContent('#ticket-total')).includes('43,00'), await p.textContent('#ticket-total'));
    // Une ligne
    await p.click('#pay-discount'); await p.waitForTimeout(300);
    await p.click('#dm-scope [data-scope="line"]'); await p.waitForTimeout(100);
    await p.click('#dm-lines [data-line="1"]');
    await p.click('#dm-apply'); await p.waitForTimeout(400);
    check('une seule ligne (Barbe 10,00 − 10 %) : 46,00', (await p.textContent('#ticket-total')).includes('46,00'), await p.textContent('#ticket-total'));
    await p.evaluate(() => changeQty(1, -1)); await p.waitForTimeout(200);
    check('la ligne remisée retirée : la remise disparaît d\'elle-même', await p.evaluate(() => ticketDiscount === null) && (await p.textContent('#ticket-total')).includes('37,00'));
    // Retirer la remise
    await p.click('#pay-discount'); await p.waitForTimeout(300);
    await p.click('#dm-apply'); await p.waitForTimeout(300);
    const stillOpen = await p.evaluate(() => !!document.querySelector('.modal-overlay #dm-apply'));
    check('sans motif : la fenêtre refuse d\'appliquer', stillOpen);
    await p.click('#dm-reasons [data-reason="Client fidèle"]');
    await p.click('#dm-apply'); await p.waitForTimeout(300);
    await p.click('.ticket-discount .td-x'); await p.waitForTimeout(200);
    check('« ✕ » retire la remise', (await p.textContent('#ticket-total')).includes('37,00') && await p.evaluate(() => ticketDiscount === null));

    // Au-delà du plafond : mot de passe admin, puis vente.
    await setTicket([L('Coupe 201e', 2000)]);
    await p.click('#pay-discount'); await p.waitForTimeout(300);
    await p.fill('#dm-value', '50');
    await p.click('#dm-reasons [data-reason="Famille / ami"]');
    check('50 % : le mot de passe admin est demandé', await p.isVisible('#dm-admin-pw'));
    await p.fill('#dm-admin-pw', 'faux'); await p.click('#dm-apply'); await p.waitForTimeout(800);
    check('mauvais mot de passe : pas appliquée', await p.evaluate(() => ticketDiscount === null));
    await p.fill('#dm-admin-pw', 'adminpw'); await p.click('#dm-apply'); await p.waitForTimeout(800);
    check('bon mot de passe : appliquée, jeton gardé (pas le mot de passe)', await p.evaluate(() => !!(ticketDiscount && ticketDiscount.adminToken && JSON.stringify(ticketDiscount).indexOf('adminpw') === -1)));
    await p.click('#pay-especes'); await p.click('.cc-exact'); await p.click('.cc-go'); await p.waitForTimeout(2500);
    check('vente à 50 % enregistrée, « validé admin »', sql("SELECT CONCAT(total_price_cents,'|',discount_by) FROM sales WHERE salon_id='s1' ORDER BY created_at DESC, ticket_number DESC LIMIT 1") === '1000|Alice (validé admin)');
    await p.evaluate(() => document.getElementById('receipt-overlay').classList.remove('on'));

    // Carte cadeau : bloquée.
    await setTicket([L('Coupe', 2000)]);
    await p.evaluate(() => { ticketDiscount = { mode: 'pct', value: 10, scope: 'all', reason: 'x' }; ticket.push({ item_type: 'product', item_id: null, item_name: 'Carte cadeau', unit_price_cents: 5000, quantity: 1, barber_id: 'b1', gift_card: true, gift_to: { name: 'A', phone: '1', email: 'a@b.fr' } }); renderTicket(); });
    await p.click('#pay-especes'); await p.waitForTimeout(600);
    check('cadeau + remise : refusé avant tout encaissement', await p.evaluate(() => !paymentInFlight && ticket.length === 2 && !document.querySelector('.cc-box')));
    await p.evaluate(() => clearTicket());

    // Historique de caisse : badge
    await p.evaluate(() => loadCaisseHistory()); await p.waitForTimeout(1200);
    const hist = await p.textContent('#history-list');
    check('historique de caisse : badge « remise −10 % · Client fidèle »', /remise −10 % · −3,40 € · Client fidèle/.test(hist), hist.replace(/\s+/g, ' ').slice(0, 200));
    // Tiroir du client : lignes Remise / Encaissé et historique
    const drawer = await p.evaluate(() => {
      var d = { discount_cents: 220, original_cents: 2200, paid_cents: 1980, label: '10 %', reason: 'Client fidèle', by: 'Alice', ticket_number: 12, payment_method: 'cb', at: new Date().toISOString() };
      var html = apptInfoRowsHtml({ scheduled_at: '2026-12-21 15:10:00', barber_name: 'Alice', service_name: 'Coupe', pricing: { service_price_cents: 2200, service_duration_min: 30, extras: [], products: [], total_cents: 2200, total_duration_min: 30, discount: d } });
      adRenderVisits([{ checkin_at: new Date().toISOString(), service_name: 'Coupe', status: 'done', total_price_cents: 2200, discount: d }, { checkin_at: new Date().toISOString(), service_name: 'Coupe', status: 'done', total_price_cents: 1500 }]);
      var tmp = document.createElement('div'); tmp.innerHTML = html;
      return { info: tmp.textContent, visits: document.getElementById('ad-visits').textContent, count: document.getElementById('ad-visit-count').textContent };
    });
    check('tiroir : ligne « Remise » (−10 %, motif, qui) et « Encaissé »', /Remise/.test(drawer.info) && /−10 %/.test(drawer.info) && /Client fidèle · par Alice/.test(drawer.info) && /Encaissé/.test(drawer.info) && /19,80/.test(drawer.info) && /ticket n° 12/.test(drawer.info), drawer.info);
    check('tiroir : historique avec prix barré et badge', /22,00 € 19,80 €/.test(drawer.visits) && /remise −10 % · Client fidèle/.test(drawer.visits), drawer.visits);
    check('tiroir : résumé « 1 avec remise »', /2 passages au total · 1 avec remise \(−2,20 €\)/.test(drawer.count), drawer.count);
    // Ticket Z (écran + texte imprimé)
    const z = await p.evaluate((r) => { var t = document.createElement('div'); t.innerHTML = zDiscountHtml(r); return { html: t.textContent, txt: buildZText(r, { salonName: 'S' }) }; }, zBefore);
    check('ticket Z : CA brut, remises, CA net et par personne', /Chiffre d'affaires brut/.test(z.html) && /Remises accordées/.test(z.html) && /Chiffre d'affaires net/.test(z.html) && /Alice/.test(z.html), z.html);
    check('ticket Z imprimé : bloc REMISES', /REMISES/.test(z.txt) && /CA net/.test(z.txt), z.txt.slice(-400));
    check('aucune erreur JavaScript', errs.length === 0, errs.join(' | '));
    await b.close();
  }

  // Dashboard et Mon poste chargent sans erreur (helpers partagés).
  if (playwright) {
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
    const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(BASE + '/poste.html?salon=test'); await p.waitForTimeout(1200);
    const ok = await p.evaluate(() => typeof discountBadgeHtml === 'function' && typeof visitPriceHtml === 'function');
    check('Mon poste : affichage de la remise disponible, sans erreur', ok && errs.length === 0, errs.join(' | '));
    await b.close();
  }

  // Nettoyage : ventes de ce test et clôture.
  sql("DELETE FROM cash_closings WHERE salon_id='s1'; DELETE FROM queue WHERE id IN ('t201-q1','t201-q2'); DELETE FROM sales WHERE salon_id='s1' AND created_at > UTC_TIMESTAMP() - INTERVAL 15 MINUTE AND (discount_cents > 0 OR id IN (SELECT sale_id FROM sale_items WHERE item_name IN ('Coupe','Coupe + barbe','Cire coiffante','Coupe 201','Cire 201','Barbe','Gel')));");
  console.log(`\n${pass} OK, ${fail} ECHEC  (ventes avant : ${startSales})`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

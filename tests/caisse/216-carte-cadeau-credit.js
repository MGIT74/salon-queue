// Carte cadeau en crédit : vente, paiement en plusieurs fois, complément, RDV réservé avec la carte, correction admin, anciennes
// cartes converties, sécurité (code, bénéficiaire, deux caisses en même temps). Vrai serveur (3999) et vraies pages.
const { execSync } = require('child_process');
const crypto = require('crypto');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 500) + ']')); };
const U = 'http://127.0.0.1:3999', SHOT = process.env.SHOT_DIR, MAIL = 'aldin@t216.fr';
const uuid = () => crypto.randomUUID();
const B1 = { 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const api = async (m, u, body, h) => { const r = await fetch(U + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' }, h || B1), body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const L = (name, cents, o) => Object.assign({ item_type: 'service', item_id: 'sv1', item_name: 'T216 ' + name, unit_price_cents: cents, quantity: 1, barber_id: 'b1' }, o);
const CARD = "SELECT id FROM gift_cards WHERE recipient_email='" + MAIL + "'";
const clean = () => sql(`SET FOREIGN_KEY_CHECKS=0; DELETE FROM gift_card_holds; DELETE FROM gift_card_moves WHERE gift_card_id IN (${CARD}) OR gift_card_id LIKE 't216%';
  DELETE FROM sales WHERE id IN (SELECT sale_id FROM sale_items WHERE item_name LIKE 'T216%' OR item_name='Carte cadeau'); DELETE FROM sale_items WHERE item_name LIKE 'T216%' OR item_name='Carte cadeau';
  DELETE FROM gift_cards WHERE recipient_email='${MAIL}' OR id LIKE 't216%'; DELETE FROM appointments WHERE client_name LIKE '%T216%' OR id LIKE 't216%'; DELETE FROM queue WHERE client_name LIKE '%T216%' OR id LIKE 't216%';
  DELETE FROM client_sessions WHERE client_id IN ('t216c','t216v'); DELETE FROM clients WHERE id IN ('t216c','t216v'); DELETE FROM cash_closings WHERE salon_id='s1';`);
const bal = () => Number(sql(`SELECT COALESCE(SUM(amount_cents),0) FROM gift_card_moves WHERE gift_card_id IN (${CARD})`));
const lastSale = () => sql("SELECT CONCAT_WS('|',s.payment_method,s.total_price_cents,s.gift_cents,IFNULL(s.gift_left_cents,'-'),(SELECT GROUP_CONCAT(CONCAT(quantity,'x',unit_price_cents,'+',gift_cents) ORDER BY item_name, unit_price_cents) FROM sale_items WHERE sale_id=s.id)) FROM sales s WHERE s.salon_id='s1' ORDER BY s.ticket_number DESC LIMIT 1");
const sell = (cents, o) => api('POST', '/api/sales', Object.assign({ payment_method: 'especes', barber_id: 'b1', items: [{ item_type: 'product', item_name: 'Carte cadeau', unit_price_cents: cents, quantity: 1, gift_card: true, barber_id: 'b1' }], gift: { recipient_name: 'Aldin T216', recipient_phone: '0612345678', recipient_email: MAIL } }, o));
(async () => {
  let b = null; const errs = [];
  try {
    clean();
    console.log('\n[1] Vendre et dépenser en plusieurs fois');
    let r = await sell(10500), code = r.body.gift && r.body.gift.code;
    check('carte de 105 € vendue, code de 8 caractères', r.status === 200 && /^[A-HJ-NP-Z2-9]{8}$/.test(code || ''), r);
    check('un mouvement « achat » de 105 €', bal() === 10500);
    r = await api('POST', '/api/sales/gift-cards/check', { code: code.slice(0, 4).toLowerCase() + ' ' + code.slice(4) });
    check('solde lu avec le code (minuscules et espace acceptés)', r.body.card && r.body.card.available_cents === 10500 && !('recipient_email' in r.body.card), r);
    const spend = (items, cents, o) => api('POST', '/api/sales', Object.assign({ payment_method: 'cadeau', items, gift_payment: { code, amount_cents: cents } }, o));
    r = await spend([L('Coupe', 1500)], 1500);
    check('15 € payés avec la carte : il reste 90 €', r.status === 200 && r.body.gift_used.left_cents === 9000 && bal() === 9000, r);
    check('vente à 0 € encaissé, 15 € notés sur la carte', lastSale() === 'cadeau|0|1500|9000|1x0+1500', lastSale());
    r = await spend([L('Coupe', 1500, { quantity: 3 }), L('Soin', 800)], 2000, { payment_method: 'especes', cash_received_cents: 4000 });
    check('complément en espèces : 20 € sur la carte, 33 € encaissés, lignes exactes', lastSale() === 'especes|3300|2000|7000|1x0+1500,1x1000+500,1x1500+0,1x800+0', lastSale());
    check('la somme des lignes = le ticket', Number(sql("SELECT SUM(quantity*unit_price_cents+gift_cents) FROM sale_items WHERE sale_id=(SELECT id FROM sales WHERE salon_id='s1' ORDER BY ticket_number DESC LIMIT 1)")) === 5300);

    console.log('\n[2] Sécurité');
    r = await spend([L('Coupe', 9000)], 9000); check('plus que le solde : refusé, rien ne bouge', r.status === 409 && /70,00 €/.test(r.body.error) && bal() === 7000, r);
    r = await spend([L('Coupe', 1500)], 3000, { payment_method: 'especes' }); check('plus que le ticket : refusé', r.status === 400 && bal() === 7000, r);
    r = await spend([L('Coupe', 1500)], 1000); check('carte seule sans couvrir le ticket : refusé', r.status === 400 && bal() === 7000, r);
    for (const v of [-500, 0, 1.5, 'abc']) { r = await spend([L('Coupe', 1500)], v); check('montant ' + v + ' : refusé', r.status === 400 && bal() === 7000, r); }
    r = await api('POST', '/api/sales', { payment_method: 'cadeau', items: [L('Coupe', 1500)] }); check('« cadeau » sans carte : refusé', r.status === 400, r);
    r = await api('POST', '/api/sales', { payment_method: 'cadeau', items: [L('Coupe', 1500)], gift_payment: { amount_cents: 1500 } }); check('sans code ni RDV lié : refusé', r.status === 400, r);
    r = await sell(2000, { payment_method: 'cadeau', gift_payment: { code, amount_cents: 2000 } }); check('acheter une carte avec une carte : refusé', r.status === 400 && bal() === 7000, r);
    r = await sell(50); check('carte de 0,50 € : refusée', r.status === 400, r); r = await sell(200000); check('carte de 2 000 € : refusée', r.status === 400, r);
    const both = await Promise.all([1, 2, 3].map(() => spend([L('Coupe', 5000)], 5000)));
    check('3 paiements de 50 € en même temps sur 70 € : un seul passe', both.filter((x) => x.status === 200).length === 1 && bal() === 2000, both.map((x) => x.status));
    const id = uuid(), same = [await spend([L('Coupe', 500)], 500, { client_request_id: id }), await spend([L('Coupe', 500)], 500, { client_request_id: id })];
    check('même demande envoyée deux fois : débitée une fois', same[1].body.duplicate === true && same[1].body.gift_used.left_cents === 1500 && bal() === 1500, same);
    const cid = sql(CARD);
    r = await api('POST', '/api/sales/gift-cards/' + cid + '/redeem', { queue_id: 'x' }); check('ancienne caisse non rechargée : ne peut plus vider la carte', r.status === 410 && bal() === 1500, r);
    r = await api('GET', '/api/sales/gift-cards/lookup?code=' + code, null, {}); check('borne : prénom et solde, jamais l\'email ni le téléphone', r.body.gift.first_name === 'Aldin' && r.body.gift.available_cents === 1500 && !/t216\.fr|061234/.test(JSON.stringify(r.body)), r);
    r = await api('POST', '/api/sales/gift-cards/check', { code }, {}); check('solde caisse : réservé à l\'équipe', r.status === 401 || r.status === 403, r);
    const hid = uuid();
    r = await api('POST', '/api/sales/gift-cards/hold', { code, amount_cents: 1200, client_request_id: hid }); check('complément CB : la part carte est gardée', r.status === 200, r);
    r = await spend([L('Coupe', 1000)], 1000); check('... une autre caisse ne peut pas la prendre', r.status === 409 && /3,00 €/.test(r.body.error), r);
    r = await spend([L('Coupe', 2000)], 1200, { payment_method: 'cb', client_request_id: hid }); check('... la vente CB passe, la réserve disparaît', r.status === 200 && bal() === 300 && sql('SELECT COUNT(*) FROM gift_card_holds') === '0', r);

    console.log('\n[3] Admin');
    const lg = await api('POST', '/api/signup/login-lookup', {}, {});
    const A = { 'X-Admin-Password': 'adminpw' }; const adj = (body, h) => api('POST', '/api/owner/gift-cards/' + cid + '/adjust', body, h || A);
    r = await adj({ amount_cents: 8700, reason: 'Geste commercial', password: 'adminpw' }); check('admin : +87 € avec motif', r.status === 200 && r.body.balance_cents === 9000 && bal() === 9000, r);
    r = await adj({ amount_cents: 100, reason: 'Essai', password: 'faux' }); check('mauvais mot de passe : refusé', r.status === 403 && bal() === 9000, r);
    r = await adj({ amount_cents: 100, reason: '', password: 'adminpw' }); check('sans motif : refusé', r.status === 400, r);
    r = await adj({ amount_cents: -9100, reason: 'Trop', password: 'adminpw' }); check('en dessous de 0 € : refusé', r.status === 409 && bal() === 9000, r);
    r = await adj({ amount_cents: 100, reason: 'Essai', password: 'adminpw' }, B1); check('un coiffeur ne peut pas ajouter de crédit', r.status === 401 || r.status === 403, r);
    r = await api('DELETE', '/api/owner/gift-cards/' + cid, null, A); check('une carte ne se supprime plus', r.status === 409 && sql(CARD) === cid, r);
    r = await api('GET', '/api/owner/gift-cards', null, A); const g = r.body.items.find((x) => x.id === cid);
    check('liste admin : solde, historique, total à utiliser', g.balance_cents === 9000 && g.moves[0].label === 'Geste commercial' && g.moves[g.moves.length - 1].kind === 'load' && r.body.outstanding_cents >= 9000, g);
    await api('POST', '/api/owner/gift-cards/' + cid + '/void', null, A); r = await spend([L('Coupe', 500)], 500); check('carte bloquée : inutilisable', r.status === 409 && /bloquée/.test(r.body.error) && bal() === 9000, r);
    await api('POST', '/api/owner/gift-cards/' + cid + '/void', null, A);

    console.log('\n[4] Clôture : jamais compté deux fois');
    r = await api('GET', '/api/owner/caisse/current-period', null, A);
    const mine = sql("SELECT CONCAT(SUM(total_price_cents),'|',SUM(gift_cents),'|',SUM(gift_sold_cents)) FROM sales WHERE salon_id='s1'").split('|').map(Number);
    check('total = argent encaissé ; cartes vendues et utilisées à part', r.body.total_cents === mine[0] && r.body.gift_cards.used_cents === mine[1] && r.body.gift_cards.sold_cents === mine[2] && mine[1] > 0 && !('cadeau' in r.body.by_method), [r.body, mine]);
    check('par coiffeur = total', Object.values(r.body.by_barber).reduce((a, x) => a + x.total_cents, 0) === r.body.total_cents, r.body.by_barber);

    console.log('\n[5] Rendez-vous réservé avec la carte');
    sql(`INSERT INTO clients (id,owner_id,salon_id,name,email,phone,password_hash,email_verified) VALUES ('t216c',(SELECT owner_id FROM salons WHERE id='s1'),'s1','Aldin T216','${MAIL}','0612345678','x',1),('t216v',(SELECT owner_id FROM salons WHERE id='s1'),'s1','Voleur T216','voleur@t216.fr','0699999999','x',1);
      INSERT INTO client_sessions (token,client_id,expires_at) VALUES ('t216tok','t216c',NOW()+INTERVAL 1 DAY),('t216tokv','t216v',NOW()+INTERVAL 1 DAY);`);
    const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    let date = null, slots = [];
    for (let i = 2; i < 12 && !slots.length; i++) { date = day(i); r = await api('GET', '/api/appointments/availability?barber_id=b2&service_id=sv1&date=' + date, null, {}); slots = (r.body.slots || []).map((x) => x.time || x); }
    const book = (tok, name, mail, time) => api('POST', '/api/appointments', { client_name: name, email: mail, phone: '0612345678', service_id: 'sv1', extras: [], barber_id: 'b2', date, time, gift_id: cid }, { 'X-Client-Token': tok });
    r = await book('t216tokv', 'Voleur T216', 'voleur@t216.fr', slots[0]); check('un autre compte ne peut pas réserver avec cette carte', r.status === 403, r);
    r = await book('t216tokv', 'Voleur T216', MAIL, slots[0]); check('... même en tapant l\'email du bénéficiaire', r.status === 403, r);
    r = await book('t216tok', 'Aldin T216', MAIL, slots[0]); check('le bénéficiaire réserve : 20 € mis de côté', r.status === 200 && r.body.gift_hold_cents === 2000, r); const ap = r.body.id;
    const me = async () => (await api('GET', '/api/client-auth/me', null, { 'X-Client-Token': 't216tok' })).body.gift_cards.find((y) => y.id === cid);
    let c = await me(); check('compte client : solde 90 €, 70 € disponibles, historique', c.balance_cents === 9000 && c.held_cents === 2000 && c.available_cents === 7000 && c.moves.length > 3, c);
    r = await spend([L('Coupe', 8000)], 8000); check('la caisse ne peut pas prendre l\'argent mis de côté', r.status === 409 && /70,00 €/.test(r.body.error), r);
    sql(`UPDATE appointments SET status='cancelled' WHERE id='${ap}'`); c = await me(); check('RDV annulé : l\'argent revient', c.available_cents === 9000, c);
    const q = 't216q' + Date.now(); sql(`UPDATE appointments SET status='confirmed', scheduled_at=NOW(), promoted_queue_id='${q}' WHERE id='${ap}'; INSERT INTO queue (id,salon_id,client_name,email,phone,service_id,barber_id,status,checkin_at,is_appointment,gift_card_id) VALUES ('${q}','s1','Aldin T216','${MAIL}','0612345678','sv1','b1','cancelled',NOW(),1,'${cid}')`);
    c = await me(); check('client absent : l\'argent revient', c.available_cents === 9000, c);
    sql(`UPDATE queue SET status='done', start_at=NOW()-INTERVAL 30 MINUTE, end_at=NOW() WHERE id='${q}'`); c = await me(); check('coupe terminée, pas encore encaissée : toujours mis de côté', c.available_cents === 7000, c);
    r = await api('POST', '/api/sales/gift-cards/check', { queue_id: q }); check('caisse : la carte du RDV s\'ouvre sans code, tout est utilisable pour lui', r.body.card && r.body.card.available_cents === 9000, r);
    r = await api('POST', '/api/sales', { payment_method: 'cadeau', queue_id: q, items: [L('Coupe', 2000)], gift_payment: { amount_cents: 2000 } }); c = await me();
    check('encaissé avec la carte du RDV : 70 €, plus rien de côté, client réglé', r.status === 200 && c.balance_cents === 7000 && c.held_cents === 0 && sql(`SELECT paid_at IS NOT NULL FROM queue WHERE id='${q}'`) === '1', [r, c]);
    r = await api('DELETE', '/api/queue/' + q, null, A); 
    check('fiche supprimée par l\'admin : le crédit revient sur la carte', bal() === 9000, r);

    console.log('\n[6] Cartes d\'avant');
    sql(`INSERT INTO sales (id,salon_id,payment_method,total_price_cents,ticket_number,created_at) VALUES ('t216s','s1','cb',10500,-216,NOW()-INTERVAL 9 DAY);
      INSERT INTO sale_items (id,sale_id,item_type,item_name,unit_price_cents,quantity) VALUES ('t216si','t216s','service','T216 ancienne',10500,1);
      INSERT INTO gift_cards (id,salon_id,sale_id,recipient_name,recipient_phone,recipient_email,amount_cents,code,used_at,created_at) VALUES ('t216g1','s1','t216s','Ancien T216','1','a@x.fr',10500,'T216AAAA',NULL,NOW()-INTERVAL 9 DAY),('t216g2','s1','t216s','Ancien2 T216','1','b@x.fr',2000,'T216BBBB',NOW()-INTERVAL 2 DAY,NOW()-INTERVAL 9 DAY);`);
    for (let i = 0; i < 2; i++) execSync('mariadb -uroot salonq < sql/schema.sql', { cwd: __dirname + '/../..', stdio: 'ignore' });
    check('carte non utilisée : tout son montant en crédit, une seule fois', sql("SELECT CONCAT(COUNT(*),'|',SUM(amount_cents)) FROM gift_card_moves WHERE gift_card_id='t216g1'") === '1|10500');
    check('carte déjà utilisée : 0 €', sql("SELECT SUM(amount_cents) FROM gift_card_moves WHERE gift_card_id='t216g2'") === '0');

    if (!playwright) throw new Error('Chromium indisponible');
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim(); b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    const T = async (p, q2) => (await p.innerText(q2)).replace(/\s+/g, ' ').trim();
    const snap = async (p, n) => { if (SHOT) await p.screenshot({ path: SHOT + '/gc-' + n + '.png' }); };
    const caisse = async (w, h, theme) => {
      const x = await b.newContext({ viewport: { width: w, height: h } }), p = await x.newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.addInitScript(() => { window.print = () => {}; });
      await p.goto(U + '/caisse.html?salon=test'); await p.waitForTimeout(1200); await p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); }); await p.waitForTimeout(2500);
      await p.evaluate((t) => { document.documentElement.dataset.theme = t; doSwitchCaisseTab('caisse'); window.__drawer = 0; const o = openCashDrawerOnCash; openCashDrawerOnCash = function () { window.__drawer++; return o.apply(this, arguments); }; }, theme || 'dark'); await p.waitForTimeout(400); return p;
    };
    const fill = (p, lines, q2) => p.evaluate(([l, id]) => { closeReceipt(); ticket = l; ticketDiscount = null; ticketGroup = []; ticketMode = null; ticketQueueId = id || null; renderTicket(); }, [lines, q2]);

    console.log('\n[7] Caisse : vendre');
    let p = await caisse(1200, 850);
    check('un seul bouton « Carte cadeau » dans le ticket, plus d\'ancienne case', await p.isVisible('.ticket-panel #pay-gift') && await p.isEnabled('#pay-gift') && !(await p.$('#gift-checkbox')) && await p.locator('#cat-tabs', { hasText: 'Carte cadeau' }).count() === 0);
    await snap(p, 'ticket'); await p.click('#pay-gift'); check('ticket vide : pop-up « Vendre une carte cadeau », 50 € par défaut', /Vendre une carte cadeau/.test(await T(p, '.gc-box')) && await T(p, '.gc-box .cc-go') === 'Ajouter au ticket : 50,00 €', await T(p, '.gc-box'));
    await p.click('.gc-box .cc-go'); check('coordonnées obligatoires', (await T(p, '.gc-err')).length > 5 && await p.isVisible('.gc-box'));
    await p.fill('#gc-other', '30,5'); check('autre montant : 30,50 €', await T(p, '.gc-box .cc-go') === 'Ajouter au ticket : 30,50 €'); await p.fill('#gc-other', '5000'); await p.fill('#gc-name', 'Aldin T216'); await p.fill('#gc-phone', '0612345678'); await p.fill('#gc-email', MAIL); await p.click('.gc-box .cc-go'); check('au-dessus de 1 000 € : refusé', /1000,00/.test(await T(p, '.gc-err')), await T(p, '.gc-err'));
    await p.fill('#gc-other', ''); await p.click('.gc-amounts [data-a="5000"]'); await snap(p, 'vendre'); await p.click('.gc-box .cc-go'); await p.click('[data-act="new"]');
    check('ligne « Carte cadeau, pour Aldin » : 50 €', /Carte cadeau Pour Aldin T216/.test(await T(p, '#ticket-lines')) && await T(p, '#ticket-total') === '50,00 €', await T(p, '#ticket-lines'));
    await p.click('#pay-gift'); check('retoucher le bouton : on corrige la même carte', await p.inputValue('#gc-name') === 'Aldin T216'); await p.click('.gc-box .cc-x');
    await p.click('#pay-especes'); await p.click('.cc-exact'); await p.click('.cc-go'); await p.waitForSelector('.rgift-code', { timeout: 8000 });
    const code2 = await T(p, '.rgift-code'), rec = await T(p, '#receipt-box');
    check('payée : reçu avec le code et le montant, sans « une seule fois »', /^[A-Z0-9]{8}$/.test(code2) && /Valeur 50,00 €/.test(rec) && !/une seule fois/.test(rec) && !/Offert/.test(rec) && await p.evaluate(() => ticket.length) === 0, rec);
    const bal2 = () => Number(sql(`SELECT SUM(amount_cents) FROM gift_card_moves WHERE gift_card_id=(SELECT id FROM gift_cards WHERE code='${code2}')`)); check('50 € de crédit créés', bal2() === 5000);

    console.log('\n[8] Caisse : payer');
    const svc = L('Coupe', 2000), dr = () => p.evaluate(() => window.__drawer);
    await fill(p, [svc]); await p.click('#pay-gift'); check('ticket rempli : on demande le code', await p.isVisible('#gc-code')); await snap(p, 'code'); await p.waitForTimeout(200); check('le curseur reste dans la pop-up (la douchette ne le reprend pas)', await p.evaluate(() => document.activeElement.id) === 'gc-code');
    await p.keyboard.type('ZZZZ9999'); await p.keyboard.press('Enter'); await p.waitForTimeout(500); check('code inconnu : message, on reste là', /introuvable/.test(await T(p, '.gc-err')) && await p.evaluate(() => ticket.length) === 1);
    await p.fill('#gc-code', code2.slice(0, 4).toLowerCase() + ' ' + code2.slice(4)); await p.keyboard.press('Enter'); await p.waitForSelector('.gc-bal');
    check('solde 50 €, pris 20 €, il restera 30 €', /Solde 50,00 €.*Ticket 20,00 € Pris sur la carte 20,00 € Il restera sur la carte 30,00 €/.test(await T(p, '.gc-box')), await T(p, '.gc-box')); await snap(p, 'payer');
    await p.click('.gc-box .cc-x'); check('fermer : rien n\'est pris, ticket gardé', bal2() === 5000 && await p.evaluate(() => ticket.length) === 1);
    const pay = async (c, how) => { await p.click('#pay-gift'); await p.fill('#gc-code', c); await p.click('.cc-go'); await p.waitForSelector('.gc-bal'); await p.dblclick('[data-pay="' + how + '"]').catch(() => {}); };
    let d0 = await dr(); await pay(code2, 'cadeau'); await p.waitForSelector('.receipt-overlay.on .rgive', { timeout: 8000 });
    const r1 = await T(p, '#receipt-box');
    check('payé une seule fois : reste 30 € en haut du reçu, « Carte cadeau 20,00 € »', bal2() === 3000 && /^Reste sur la carte 30,00 €/.test(r1) && /TOTAL TTC 20,00 €/.test(r1) && /Carte cadeau 20,00 €/.test(r1), r1); await snap(p, 'recu');
    check('tout payé par la carte : le tiroir ne s\'ouvre pas', await dr() === d0);
    const txt = await p.evaluate(() => buildReceiptText(currentReceiptCtx.lines, currentReceiptCtx.total, currentReceiptCtx.method, currentReceiptCtx)); check('ticket imprimé : part de la carte et reste, 32 colonnes', /Carte cadeau +20,00 EUR/.test(txt) && /Reste carte cadeau +30,00 EUR/.test(txt) && txt.split('\n').filter((l) => /arte cadeau/.test(l)).every((l) => l.length <= 32), txt);
    await fill(p, [L('Coupe', 2000), L('Soin', 2500)]); await p.click('#pay-gift'); await p.fill('#gc-code', code2); await p.click('.cc-go'); await p.waitForSelector('.gc-rest'); check('pas assez : « Le client complète 15,00 € »', /Le client complète 15,00 €/.test(await T(p, '.gc-box'))); await snap(p, 'manque');
    d0 = await dr(); await p.click('[data-pay="especes"]'); await p.waitForSelector('.cc-res'); check('espèces : le rendu porte sur le complément', /À payer 15,00 €/.test(await T(p, '.cc-out')), await T(p, '.cc-out')); await p.click('[aria-label="Billet de 20 €"]'); await p.click('.cc-go'); await p.waitForSelector('.receipt-overlay.on', { timeout: 8000 });
    const r2 = await T(p, '#receipt-box'); check('reçu : carte 30 €, espèces 15 €, rendu 5 €, reste 0 €', bal2() === 0 && /Carte cadeau 30,00 € Espèces 15,00 € Reçu en espèces 20,00 € Rendu 5,00 €/.test(r2) && /À rendre 5,00 €/.test(r2) && await dr() === d0 + 1, r2);
    await fill(p, [svc]); await p.click('#pay-gift'); await p.fill('#gc-code', code2); await p.click('.cc-go'); await p.waitForSelector('.gc-bal'); check('carte vide : on ne peut pas payer avec', !(await p.$('[data-pay]')) && /ne reste plus de crédit/.test(await T(p, '.gc-box')), await T(p, '.gc-box')); await p.click('.gc-box .cc-x');
    sql(`UPDATE gift_cards SET code='T216CODE' WHERE id='${cid}'`); let charged = null;
    await p.route('**/api/tpe/charge', (x) => { charged = JSON.parse(x.request().postData()).amount_cents; x.fulfill({ json: { ok: true, success: true, status: 'done', job_id: 'x' } }); }); await p.route('**/api/tpe/charge/*', (x) => x.fulfill({ json: { ok: true, status: 'done', success: true } }));
    const b0 = bal() - bal2(); await fill(p, [L('Coupe', b0 + 1200)]); await pay('T216CODE', 'cb'); await p.waitForSelector('.receipt-overlay.on', { timeout: 15000 });
    check('CB : le terminal ne débite que le complément (12 €)', charged === 1200 && bal() === 0 && /Carte bancaire 12,00 €/.test(await T(p, '#receipt-box')), [charged, bal(), await T(p, '#receipt-box')]);
    await p.evaluate(() => { closeReceipt(); openCaisseHistory(); }); await p.waitForTimeout(1200); const hist = await T(p, '#history-list'); check('historique : part de la carte et reste', /Payé avec la carte cadeau 30,00 € · reste 0,00 €/.test(hist) && /Payé avec la carte cadeau 20,00 € · reste 30,00 €/.test(hist), hist);
    const idx = await p.evaluate(() => historySalesCache.findIndex((s) => s.gift_cents === 3000)); await p.evaluate((i) => reprintSale(i), idx); check('réimpression : prix réels, mêmes montants', /T216 Coupe 20,00 €.*T216 Soin 25,00 €|T216 Soin.*T216 Coupe/.test(await T(p, '#receipt-box')) && /TOTAL TTC 45,00 €/.test(await T(p, '#receipt-box')) && /Carte cadeau 30,00 € Espèces 15,00 €/.test(await T(p, '#receipt-box')), await T(p, '#receipt-box'));
    await api('POST', '/api/owner/gift-cards/' + cid + '/adjust', { amount_cents: 9000, reason: 'Remise a 90', password: 'adminpw' }, A);
    const q3 = 't216q3'; sql(`INSERT INTO queue (id,salon_id,client_name,email,phone,service_id,barber_id,status,checkin_at,start_at,end_at,gift_card_id) VALUES ('${q3}','s1','Aldin T216','${MAIL}','0612345678','sv1','b1','done',NOW()-INTERVAL 1 HOUR,NOW()-INTERVAL 40 MINUTE,NOW(),'${cid}')`); await p.waitForTimeout(1700);
    await p.evaluate(() => { closeReceipt(); closeCaisseHistory(); return loadPendingPayments(); }); await p.waitForTimeout(900); const pend = await T(p, '#pending-list'); check('« À encaisser » : le client paie avec sa carte, au prix de sa coupe', /Aldin T216/.test(pend) && /Paie avec sa carte cadeau : 90,00 €/.test(pend) && !/Utiliser le cadeau/.test(pend), pend);
    await p.evaluate((i) => usePendingForTicket(i, true), q3); await p.click('#pay-gift'); await p.waitForSelector('.gc-bal', { timeout: 5000 }); check('sa carte s\'ouvre sans redemander le code', /Solde 90,00 €/.test(await T(p, '.gc-box')), await T(p, '.gc-box')); await p.click('[data-pay="cadeau"]'); await p.waitForSelector('.receipt-overlay.on', { timeout: 8000 }); check('client réglé, reste 70 €', bal() === 7000 && sql(`SELECT paid_at IS NOT NULL FROM queue WHERE id='${q3}'`) === '1');
    await p.context().close();
    for (const [w, h, th] of [[1024, 768, 'light'], [820, 1180, 'dark'], [390, 780, 'light']]) {
      p = await caisse(w, h, th); const fit = () => p.evaluate(() => { const x = document.querySelector('.gc-box'), r = x.getBoundingClientRect(); return { over: x.scrollWidth - x.clientWidth, go: [...x.querySelectorAll('.cc-go')].every((g2) => { const q2 = g2.getBoundingClientRect(); return q2.bottom <= innerHeight && q2.top >= 0; }), small: [...x.querySelectorAll('button,input')].filter((q2) => q2.getBoundingClientRect().height < 44).length, r: [r.left, r.right] }; });
      await p.evaluate(() => openGiftCard()); const f1 = await fit(); await snap(p, 'vendre-' + w); await p.click('.gc-box .cc-x'); await fill(p, [L('Coupe', 10000)]); await p.evaluate(() => openGiftCard()); await p.fill('#gc-code', 'T216CODE'); await p.click('.cc-go'); await p.waitForSelector('.gc-rest'); const f2 = await fit(); await snap(p, 'payer-' + w);
      check(w + ' × ' + h + ' : tout tient à l\'écran, boutons assez grands', [f1, f2].every((x) => x.over <= 0 && x.go && !x.small), [f1, f2]); await p.context().close();
    }

    console.log('\n[9] Compte client, réservation, borne, admin');
    let x = await b.newContext({ viewport: { width: 390, height: 844 } }); p = await x.newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.goto(U + '/compte.html?salon=test'); await p.evaluate(() => { setClientToken('t216tok'); }); await p.reload(); await p.waitForTimeout(2200);
    const home = await T(p, '#gift-cards-section'); check('compte : reste 70 €, code, historique', /Il vous reste 70,00 €/.test(home) && /Code pour la caisse T216 CODE/.test(home) && /−/.test(home) && /Voir tout l'historique/.test(home), home); await p.click('.gift-more'); check('... tout l\'historique jusqu\'à l\'achat', /Carte reçue.*\+105,00 €/.test(await T(p, '#gift-cards-section'))); await p.evaluate(() => document.getElementById('gift-cards-section').scrollIntoView()); await snap(p, 'compte');
    await p.click('.gift-use-btn'); await p.waitForTimeout(1500);
    await p.evaluate(([d2, t2]) => { selectBookBarber(null, 'b2'); selectBookService(document.querySelector('#bk-svc-grid .item-card[data-id="sv1"]'), 'sv1'); selBookDate = d2; selBookSlot = { time: t2, barberId: 'b2' }; goToBookConfirmStep(); }, [date, slots[1]]); await p.waitForTimeout(400);
    check('confirmation : « Ma carte cadeau » déjà choisie, ou payer au salon', await p.getAttribute('.bk-pay-row >> nth=0', 'aria-checked') === 'true' && /Ma carte cadeau Il vous reste 70,00 € Payer au salon/.test(await T(p, '#bk-pay')), await T(p, '#bk-pay')); await snap(p, 'confirmer');
    await p.click('#bk-confirm-btn'); await p.waitForTimeout(1800); check('RDV pris : 20 € mis de côté', /20,00 € sont mis de côté/.test(await T(p, '#p-book-confirmed')), await T(p, 'body')); c = await me(); check('... 50 € encore disponibles', c.held_cents === 2000 && c.available_cents === 5000, c); await x.close();
    x = await b.newContext({ viewport: { width: 1024, height: 768 } }); p = await x.newPage(); p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(U + '/rdv.html?salon=test'); await p.waitForTimeout(1500); await p.evaluate(() => openGiftCodeScreen()); check('réservation sans compte : invité à se connecter, pas de code demandé', /connectez-vous à votre compte/.test(await T(p, '#p-gift-code')) && !(await p.$('#gift-code-input')));
    await p.goto(U + '/kiosk.html?salon=test'); await p.waitForTimeout(1500); await p.evaluate(() => { kioskSolo(); openGiftCodeScreen(); document.getElementById('gift-code-input').value = 'T216CODE'; lookupGiftCode(); }); await p.waitForTimeout(700); check('borne : bonjour, solde disponible, puis choix normal', /Bonjour Aldin, il vous reste 50,00 €/.test(await p.textContent('#eyebrow-home')), await p.textContent('#eyebrow-home'));
    r = await api('POST', '/api/queue/checkin', { client_name: 'Aldin T216', service_id: 'sv1', barber_id: 'b2', gift_code: 'T216CODE' }, {}); const kq = r.body.entry && r.body.entry.id; check('borne : la carte est rattachée au passage', r.status < 300 && sql(`SELECT gift_card_id FROM queue WHERE id='${kq}'`) === cid && !/t216\.fr/.test(JSON.stringify(r.body)), r);
    await p.goto(U + '/dashboard.html?salon=test'); await p.waitForTimeout(1000); await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2000); await p.evaluate(() => { setActiveTab('marketing'); }); await p.waitForTimeout(1500);
    check('admin : total à utiliser, reste et état, plus de « Supprimer »', /Total encore à utiliser/.test(await T(p, '#t-marketing')) && /70,00 €/.test(await T(p, '#gift-cards-list')) && !/Supprimer/.test(await T(p, '#gift-cards-list')), await T(p, '#gift-cards-list')); await p.evaluate(() => document.querySelector('.gift-total').scrollIntoView()); await snap(p, 'admin');
    await p.evaluate((i) => openGiftHistory(i), cid); await p.waitForTimeout(300); await p.click('#gift-h-fix'); await p.fill('#gift-fix-amount', '15'); await p.click('#gift-h-fix'); check('correction : motif demandé', /motif/.test(await T(p, '#gift-fix-err'))); await p.fill('#gift-fix-reason', 'Coupe homme déjà faite'); await p.fill('#gift-fix-pw', 'adminpw'); await snap(p, 'corriger'); await p.click('#gift-h-fix'); await p.waitForTimeout(1500); check('−15 € : reste 55 €, ligne ajoutée', bal() === 5500 && sql(`SELECT label FROM gift_card_moves WHERE gift_card_id='${cid}' ORDER BY created_at DESC LIMIT 1`) === 'Coupe homme déjà faite', bal());
    check('aucune erreur JavaScript', !errs.length, errs);
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); clean(); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

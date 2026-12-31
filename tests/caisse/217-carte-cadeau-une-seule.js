// Une seule carte cadeau par bénéficiaire : un nouvel achat s'ajoute sur sa carte (même code), regroupement des cartes d'avant
// (une fois, même email et même nom) ou à la demande de l'admin (même email). Vrai serveur (3999) et vraies pages.
const { execSync } = require('child_process');
const crypto = require('crypto'), fs = require('fs'), path = require('path');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const run = (db, q) => execSync('mariadb --default-character-set=utf8mb4 -uroot ' + db + ' -N', { input: q }).toString().trim();
const sql = (q) => run('salonq', q);
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 600) + ']')); };
Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_USER: 'sq', DB_PASSWORD: 'sqpass', DB_NAME: 'salonq' });
const U = 'http://127.0.0.1:3999', SHOT = process.env.SHOT_DIR, MAIL = 'aldin@t217.fr';
const B1 = { 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, A = { 'X-Admin-Password': 'adminpw' };
const api = async (m, u, body, h) => { const r = await fetch(U + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' }, h || B1), body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const L = (name, cents) => ({ item_type: 'service', item_id: 'sv1', item_name: 'T217 ' + name, unit_price_cents: cents, quantity: 1, barber_id: 'b1' });
const clean = () => sql(`SET FOREIGN_KEY_CHECKS=0; DELETE FROM gift_card_moves WHERE gift_card_id IN (SELECT id FROM gift_cards WHERE recipient_email LIKE '%@t217.fr');
  DELETE FROM sales WHERE id IN (SELECT sale_id FROM gift_cards WHERE recipient_email LIKE '%@t217.fr') OR id IN (SELECT sale_id FROM sale_items WHERE item_name LIKE 'T217%' OR item_name='Carte cadeau');
  DELETE FROM sale_items WHERE item_name LIKE 'T217%' OR item_name='Carte cadeau'; DELETE FROM gift_cards WHERE recipient_email LIKE '%@t217.fr'; DELETE FROM appointments WHERE id LIKE 't217%'; DELETE FROM queue WHERE id LIKE 't217%';
  DELETE FROM client_sessions WHERE client_id='t217c'; DELETE FROM clients WHERE id='t217c'; DELETE FROM cash_closings WHERE salon_id='s1';`);
const sell = (cents, g, o) => api('POST', '/api/sales', Object.assign({ payment_method: 'especes', barber_id: 'b1', items: [{ item_type: 'product', item_name: 'Carte cadeau', unit_price_cents: cents, quantity: 1, gift_card: true }],
  gift: Object.assign({ recipient_name: 'Aldin Test', recipient_phone: '0612345678', recipient_email: MAIL }, g) }, o));
const cards = (mail = MAIL) => sql(`SELECT GROUP_CONCAT(CONCAT(g.code,'|',(SELECT COALESCE(SUM(amount_cents),0) FROM gift_card_moves WHERE gift_card_id=g.id),'|',g.merged_into IS NOT NULL) ORDER BY g.created_at, g.merged_into IS NOT NULL SEPARATOR ' ') FROM gift_cards g WHERE recipient_email='${mail}'`);
const look = async (code) => (await api('POST', '/api/sales/gift-cards/check', { code })).body;
const exists = (o, h) => api('POST', '/api/sales/gift-cards/existing', Object.assign({ email: MAIL, name: 'Aldin Test', amount_cents: 3000 }, o), h);

(async () => {
  let b = null; const errs = [];
  try {
    clean();
    console.log('\n[1] Recharger la carte existante');
    let r = await exists(); check('pas encore de carte : rien à proposer', r.status === 200 && r.body.card === null, r);
    r = await sell(5000, { top_up: true }); const code = r.body.gift.code; check('« ajouter » sans carte existante : nouvelle carte créée', /^[A-Z0-9]{8}$/.test(code || ''), r);
    r = await exists({ email: ' ALDIN@t217.fr ' }); check('carte trouvée (majuscules, espaces) : le nom seulement, ni solde ni code', JSON.stringify(r.body.card) === '{"recipient_name":"Aldin Test"}', r);
    r = await exists({}, {}); check('réservé à l\'équipe', r.status === 401 || r.status === 403, r);
    r = await exists({ email: 'autre@t217.fr' }); check('autre email : rien', r.body.card === null, r);
    r = await exists({ amount_cents: 96000 }); check('au-delà de 1 000 € sur la carte : nouvelle carte', r.body.card === null, r);
    const id = crypto.randomUUID();
    r = await sell(3000, { top_up: true }, { client_request_id: id });
    check('30 € ajoutés : une seule carte, 80 €, même code', r.status === 200 && cards() === code + '|8000|0', [r, cards()]);
    check('la caisse ne reçoit ni le code ni le solde', r.body.gift.topped_up === true && !r.body.gift.code && !JSON.stringify(r.body).includes(code) && !/8000/.test(JSON.stringify(r.body)), r);
    r = await sell(3000, { top_up: true }, { client_request_id: id }); check('même vente envoyée deux fois : ajoutée une fois', r.body.duplicate === true && r.body.gift.topped_up === true && cards() === code + '|8000|0', r);
    check('chiffre d\'affaires : 30 € encaissés, carte vendue 30 €', sql("SELECT CONCAT(total_price_cents,'|',gift_sold_cents) FROM sales WHERE client_request_id='" + id + "'") === '3000|3000');
    r = await sell(2000); const code2 = r.body.gift.code; check('« Nouvelle carte » : carte à part, autre code', code2 && code2 !== code && cards().split(' ').length === 2, r);
    const cid = sql(`SELECT id FROM gift_cards WHERE code='${code}'`), cid2 = sql(`SELECT id FROM gift_cards WHERE code='${code2}'`);
    await Promise.all([1, 2, 3].map(() => sell(100, { top_up: true }))); check('trois ajouts en même temps : tous comptés', Number(sql(`SELECT SUM(amount_cents) FROM gift_card_moves WHERE gift_card_id IN ('${cid}','${cid2}')`)) === 10300, cards());

    console.log('\n[2] Regrouper (admin)');
    r = await sell(1000, { recipient_name: 'Sa Fille' }); const code3 = r.body.gift.code, cid3 = sql(`SELECT id FROM gift_cards WHERE code='${code3}'`);
    r = await sell(700, { recipient_name: 'Bloquee' }); const cid4 = sql(`SELECT id FROM gift_cards WHERE code='${r.body.gift.code}'`); await api('POST', '/api/owner/gift-cards/' + cid4 + '/void', {}, A);
    r = await sell(900, { recipient_email: 'autre@t217.fr' });
    r = await api('POST', '/api/sales', { payment_method: 'cadeau', items: [L('Coupe', 500)], gift_payment: { code: code3, amount_cents: 500 } }); const used3 = r.body.sale.id;
    sql(`SET FOREIGN_KEY_CHECKS=0; INSERT INTO appointments (id,salon_id,barber_id,client_name,email,service_id,scheduled_at,status,gift_card_id,gift_hold_cents) VALUES ('t217a','s1','b2','Aldin','${MAIL}','sv1',NOW()+INTERVAL 20 DAY,'confirmed','${cid3}',400);
      INSERT INTO queue (id,salon_id,client_name,email,service_id,barber_id,status,checkin_at,gift_card_id) VALUES ('t217q','s1','Aldin','${MAIL}','sv1','b2','cancelled',NOW(),'${cid3}')`);
    r = await api('POST', '/api/owner/gift-cards/' + cid + '/merge', {}); check('regrouper : réservé à l\'admin', r.status === 401 || r.status === 403, r);
    const due = async () => (await api('GET', '/api/owner/gift-cards', null, A)).body; const d0 = (await due()).outstanding_cents;
    r = await api('POST', '/api/owner/gift-cards/' + cid + '/merge', {}, A); check('trois cartes -> une seule de 108 €', r.status === 200 && r.body.balance_cents === 10800, r);
    const d1 = await due(), mine = d1.items.filter((x) => x.recipient_email === MAIL);
    check('l\'argent dû ne change pas, la carte bloquée et l\'autre client ne bougent pas', d1.outstanding_cents === d0 && mine.length === 2 && mine.some((x) => x.id === cid4 && x.balance_cents === 700) && cards('autre@t217.fr').split('|')[1] === '900', [d0, d1.outstanding_cents, mine.length]);
    const one = mine.find((x) => x.id === cid); check('historique complet : achats et dépenses de toutes les cartes, sans les transferts, somme = solde', one.moves.reduce((a, m) => a + m.amount_cents, 0) === 10800 && one.moves.every((m) => m.kind !== 'merge') && one.amount_cents === 11300, one);
    for (const c of [code, code2, code3]) { r = await look(c); check('le code ' + c + ' ouvre le même solde', r.card && r.card.balance_cents === 10800 && r.card.available_cents === 10400, r); }
    check('le RDV réservé et le passage suivent', sql("SELECT CONCAT((SELECT gift_card_id FROM appointments WHERE id='t217a'),'|',(SELECT gift_card_id FROM queue WHERE id='t217q'))") === cid + '|' + cid);
    r = await api('GET', '/api/sales/gift-cards/lookup?code=' + code2, null, {}); check('borne : ancien code accepté', r.body.gift && r.body.gift.available_cents === 10400, r);
    const both = await Promise.all([code, code2, code3].map((c) => api('POST', '/api/sales', { payment_method: 'cadeau', items: [L('Coupe', 6000)], gift_payment: { code: c, amount_cents: 6000 } })));
    check('trois codes en même temps : le même argent n\'est dépensé qu\'une fois', both.filter((x) => x.status === 200).length === 1 && (await look(code2)).card.balance_cents === 4800, both.map((x) => x.status));
    await require('../../src/lib/giftCards').refundSale(require('../../src/db').pool, 's1', used3).catch((e) => { throw e; });
    check('vente d\'avant le regroupement annulée : crédit rendu sur la carte unique', (await look(code)).card.balance_cents === 5300, cards());
    r = await api('POST', '/api/owner/gift-cards/' + cid + '/merge', {}, A); check('plus rien à regrouper', r.status === 409, r);
    r = await exists(); await sell(200, { top_up: true }); check('nouvel achat ensuite : sur la carte unique', (await look(code3)).card.balance_cents === 5500, cards());
    await api('POST', '/api/owner/gift-cards/' + cid + '/void', {}, A); r = await look(code2); check('bloquer la carte bloque tous ses codes', /bloquée/.test(r.error || ''), r);
    r = await exists(); check('carte bloquée : on ne propose pas de la recharger', r.body.card === null, r); await api('POST', '/api/owner/gift-cards/' + cid + '/void', {}, A);

    console.log('\n[3] Cartes déjà vendues (mise à jour de la base)');
    const schema = fs.readFileSync(path.join(__dirname, '../../sql/schema.sql'), 'utf8'), cut = schema.indexOf('-- Une seule carte cadeau par bénéficiaire'); execSync('mariadb -uroot -e "DROP DATABASE IF EXISTS t217m; CREATE DATABASE t217m CHARACTER SET utf8mb4"');
    const g = (i, n, e, c, day, x) => `INSERT INTO gift_cards (id,salon_id,sale_id,recipient_name,recipient_phone,recipient_email,amount_cents,code,created_at${x ? ',' + x : ''}) VALUES ('${i}','S','v','${n}','1','${e}',${c},'C${i}','2026-12-0${day}'${x ? ',NOW()' : ''});`;
    run('t217m', schema.slice(0, cut) + '\n'); run('t217m', 'SET FOREIGN_KEY_CHECKS=0;' + g('g1', 'Aldin', 'a@x', 2000, 1) + g('g2', 'aldin ', 'A@x', 7800, 2) + g('g3', 'Fille', 'a@x', 1000, 3) + g('g4', 'Aldin', 'a@x', 500, 4, 'voided_at') + g('g5', 'Aldin', 'a@x', 600, 5, 'used_at') + g('g6', 'Aldin', 'b@x', 900, 6) +
      "INSERT INTO appointments (id,salon_id,client_name,service_id,scheduled_at,status,gift_card_id,gift_hold_cents) VALUES ('ap','S','A','sv',NOW()+INTERVAL 1 DAY,'confirmed','g2',2000);");
    const st = () => run('t217m', "SELECT CONCAT_WS(' ',g.id,(SELECT SUM(amount_cents) FROM gift_card_moves WHERE gift_card_id=g.id),IFNULL(g.merged_into,'-')) FROM gift_cards g ORDER BY id; SELECT gift_card_id FROM appointments").replace(/\n/g, ','), want = 'g1 9800 -,g2 0 g1,g3 1000 -,g4 500 -,g5 0 -,g6 900 -,g1';
    run('t217m', schema); check('même email et même nom : regroupées dans la plus ancienne (20 + 78 = 98 €) ; autre nom, bloquée, terminée, autre email : intactes', st() === want, st());
    run('t217m', 'SET FOREIGN_KEY_CHECKS=0;' + g('g7', 'Aldin', 'a@x', 300, 7)); run('t217m', schema); check('rejoué à chaque démarrage : rien de plus, une nouvelle carte à part reste à part', st() === want.replace(/,g1$/, ',g7 300 -,g1'), st()); execSync('mariadb -uroot -e "DROP DATABASE t217m"');

    if (!playwright) throw new Error('playwright absent');
    console.log('\n[4] À l\'écran');
    b = await playwright.chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const T = (p, s) => p.$eval(s, (e) => e.innerText.replace(/\s+/g, ' ').trim());
    const page = async (w, h, th) => { const x = await b.newContext({ viewport: { width: w, height: h }, colorScheme: th || 'light' }); const p = await x.newPage(); p.on('pageerror', (e) => errs.push(e.message)); return p; };
    const snap = (p, n) => SHOT ? p.screenshot({ path: SHOT + '/217-' + n + '.png' }) : null;
    for (const [w, h, th] of [[1280, 800, 'light'], [390, 780, 'dark']]) {
      const p = await page(w, h, th); await p.goto(U + '/caisse.html?salon=test'); await p.waitForTimeout(800);
      await p.addInitScript(() => { window.print = () => {}; }); await p.reload(); await p.waitForTimeout(1200); await p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); }); await p.waitForTimeout(2500);
      await p.evaluate((t) => { document.documentElement.dataset.theme = t; doSwitchCaisseTab('caisse'); }, th); await p.waitForTimeout(300);
      const before = (await look(code)).card.balance_cents, sellUi = async (mail, name) => { await p.evaluate(() => { ticket.length = 0; ticketQueueId = null; renderTicket(); openGiftCard(); }); await p.fill('#gc-other', '30'); await p.fill('#gc-name', name); await p.fill('#gc-phone', '0612345678'); await p.fill('#gc-email', mail); await p.click('.cc-go'); };
      await sellUi('nouveau' + w + '@t217.fr', 'Nouveau'); await p.waitForSelector('.gc-box', { state: 'detached' }); check(w + ' : client sans carte, aucune question', await p.evaluate(() => ticket.length === 1 && !ticket[0].gift_to.topUp));
      await sellUi(MAIL, 'Aldin Test'); await p.waitForSelector('[data-act="add"]'); const q = await T(p, '.gc-box'); check(w + ' : « Il a déjà une carte », deux choix, pas de solde', /Il a déjà une carte Aldin Test aldin@t217.fr Ajouter 30,00 € sur sa carte Créer une nouvelle carte/.test(q), q); await snap(p, 'question-' + w);
      check(w + ' : rien ne dépasse', await p.evaluate(() => { const x = document.querySelector('.gc-box'); return x.scrollWidth <= x.clientWidth && [...x.querySelectorAll('.cc-go')].every((e) => e.getBoundingClientRect().height >= 44 && e.getBoundingClientRect().bottom <= innerHeight); }));
      await p.click('[data-act="add"]'); await p.evaluate(() => pay('especes', undefined, 3000)); await p.waitForSelector('.receipt-overlay.on', { timeout: 8000 }); await p.waitForTimeout(400); const rc = await T(p, '#receipt-box'); await snap(p, 'recu-' + w);
      check(w + ' : vendu, +30 € sur la carte, le reçu dit « Ajouté sur votre carte » sans aucun code', (await look(code)).card.balance_cents === before + 3000 && /Ajouté sur votre carte\. Votre code ne change pas/.test(rc) && ![code, code2, code3].some((c) => rc.includes(c)), rc);
      const txt = await p.evaluate(() => buildReceiptText(currentReceiptCtx.lines, currentReceiptCtx.total, currentReceiptCtx.method, currentReceiptCtx)); check(w + ' : ticket imprimé pareil, 32 colonnes', /Ajouté sur votre carte\.\n.*Votre code ne change pas\./.test(txt) && !txt.includes(code) && !/null|undefined/.test(txt) && txt.split('\n').every((l) => l.length <= 32 || /293 B/.test(l)), txt);
      await p.context().close();
    }
    r = await sell(1500, { recipient_name: 'Fils' });
    let p = await page(1280, 900); await p.goto(U + '/dashboard.html?salon=test'); await p.waitForTimeout(1000); await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2000); await p.evaluate(() => setActiveTab('marketing')); await p.waitForTimeout(1500);
    await p.evaluate((i) => openGiftHistory(i), cid); await p.waitForTimeout(300); const h = await T(p, '.modal-overlay.on'); check('admin : « Regrouper avec ses autres cartes (+15,00 €) », ajouts visibles', /Regrouper avec ses autres cartes \(\+15,00 €\)/.test(h) && /Crédit ajouté/.test(h), h); await snap(p, 'admin');
    const b4 = (await look(code)).card.balance_cents; await p.click('#gift-h-merge'); await p.waitForTimeout(500); check('confirmation claire', /On ne peut pas les séparer/.test(await T(p, 'body')) , ''); await snap(p, 'admin-confirme');
    await p.evaluate(() => { const x = [...document.querySelectorAll('.modal-overlay .btn-primary, .modal-overlay .btn-danger')].filter((e) => e.offsetParent).pop(); x.click(); }); await p.waitForTimeout(1200); check('regroupées', (await look(code)).card.balance_cents === b4 + 1500, cards()); await p.context().close();
    sql(`INSERT INTO clients (id,owner_id,salon_id,name,email,phone,password_hash,email_verified) VALUES ('t217c',(SELECT owner_id FROM salons WHERE id='s1'),'s1','Aldin','${MAIL}','0612345678','x',1); INSERT INTO client_sessions (token,client_id,expires_at) VALUES ('t217tok','t217c',NOW()+INTERVAL 1 DAY);`);
    p = await page(390, 844, 'dark'); await p.goto(U + '/compte.html?salon=test'); await p.evaluate(() => { setClientToken('t217tok'); }); await p.reload(); await p.waitForTimeout(2200); const home = await T(p, '#gift-cards-section');
    check('compte client : UNE carte, un solde, les ajouts dans l\'historique', await p.locator('#gift-cards-section .gift-card').count() === 1 && /Crédit ajouté/.test(home) && home.includes('Il vous reste ' + ((b4 + 1500) / 100).toFixed(2).replace('.', ',') + ' €'), home); await p.evaluate(() => document.querySelector('#gift-cards-section').scrollIntoView()); await snap(p, 'compte');
    check('aucune erreur JavaScript', !errs.length, errs);
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); clean(); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

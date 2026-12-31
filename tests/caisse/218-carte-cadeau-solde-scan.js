// « Voir le solde » à la caisse, code-barres sur le ticket, QR code (email, compte client), scan, code renvoyé par email.
// Vrai serveur (3999), vraies pages ; les codes sont relus par la bibliothèque ZXing, les emails par un faux serveur SMTP.
const { execSync } = require('child_process'); const net = require('net');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const S = require('../../src/lib/giftScan'), GC = require('../../src/lib/giftCards');
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 700) + ']')); };
const U = 'http://127.0.0.1:3999', SHOT = process.env.SHOT_DIR, MAIL = 'aldin@t218.fr', B1 = { 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, A = { 'X-Admin-Password': 'adminpw' };
const api = async (m, u, body, h) => { const r = await fetch(U + u, { method: m, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' }, h || B1), body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const L = (n, c) => ({ item_type: 'service', item_id: 'sv1', item_name: 'T218 ' + n, unit_price_cents: c, quantity: 1, barber_id: 'b1' }), wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = () => sql(`SET FOREIGN_KEY_CHECKS=0; DELETE FROM gift_card_moves WHERE gift_card_id IN (SELECT id FROM gift_cards WHERE recipient_email LIKE '%@t218.fr'); DELETE FROM sales WHERE id IN (SELECT sale_id FROM gift_cards WHERE recipient_email LIKE '%@t218.fr') OR id IN (SELECT sale_id FROM sale_items WHERE item_name LIKE 'T218%');
  DELETE FROM sale_items WHERE item_name LIKE 'T218%' OR item_name='Carte cadeau'; DELETE FROM gift_cards WHERE recipient_email LIKE '%@t218.fr'; DELETE FROM client_sessions WHERE client_id='t218c'; DELETE FROM clients WHERE id='t218c'; DELETE FROM cash_closings WHERE salon_id='s1';`);
const sell = (cents, g) => api('POST', '/api/sales', { payment_method: 'especes', barber_id: 'b1', items: [{ item_type: 'product', item_name: 'Carte cadeau', unit_price_cents: cents, quantity: 1, gift_card: true }], gift: Object.assign({ recipient_name: 'Aldin Test', recipient_phone: '0612345678', recipient_email: MAIL }, g) });
const mails = [], smtp = net.createServer((s) => {
  let data = false, to = '', body = '', buf = ''; s.on('error', () => {}); s.write('220 t\r\n');
  s.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\r\n')) !== -1) { const l = buf.slice(0, i); buf = buf.slice(i + 2);
    if (data) { if (l === '.') { data = false; mails.push({ to, body }); body = ''; s.write('250 OK\r\n'); } else body += l + '\n'; continue; }
    const k = l.slice(0, 4).toUpperCase(); if (k === 'RCPT') to = (l.match(/<([^>]+)>/) || [])[1]; if (k === 'DATA') { data = true; s.write('354 go\r\n'); } else if (k === 'QUIT') { s.write('221 b\r\n'); s.end(); } else s.write('250 OK\r\n'); } });
});
const png = (m) => { const x = m && m.body.match(/Content-Type: image\/png[\s\S]*?\n\n([A-Za-z0-9+/=\n]+)/); return x ? 'data:image/png;base64,' + x[1].replace(/\n/g, '') : null; };

(async () => {
  let b = null; const errs = [], old = sql("SELECT value FROM settings WHERE salon_id='s1' AND `key`='smtp_host'");
  try {
    clean();
    console.log('\n[1] Le code à scanner');
    let bad = 0; for (let i = 0; i < 5000; i++) { const c = GC.generateCode(), s = S.toScan(c); if (!/^77\d{14}$/.test(s) || GC.normCode(s) !== c) bad++; } check('5 000 codes : 16 chiffres, et retour au même code', !bad, bad);
    const s0 = S.toScan('BQF4R9MT'); let ko = 0; for (let i = 2; i < 16; i++) for (let d = 1; d < 10; d++) if (S.fromScan(s0.slice(0, i) + (Number(s0[i]) + d) % 10 + s0.slice(i + 1))) ko++; check('un chiffre mal lu : toujours refusé', !ko, ko);
    check('un produit (13), une carte de fidélité (20) : pas une carte cadeau', !S.fromScan('3760123456789') && !S.fromScan('77' + '1'.repeat(18)));

    console.log('\n[2] Serveur');
    let r = await sell(10500), code = r.body.gift.code, scan = r.body.gift.scan; check('vente : code, chiffres du code-barres et barres', scan === S.toScan(code) && /^[01]{123}$/.test(r.body.gift.bars), r);
    await api('POST', '/api/sales', { payment_method: 'cadeau', items: [L('Coupe', 1500)], gift_payment: { code: scan, amount_cents: 1500 } }).then((x) => check('payer avec le code scanné', x.status === 200 && x.body.gift_used.left_cents === 9000, x));
    r = await api('POST', '/api/sales/gift-cards/check', { code: scan, with_moves: true }); check('solde avec le code scanné : 90 €, derniers mouvements, ni email ni nom du vendeur', r.body.card.balance_cents === 9000 && r.body.card.moves.length === 2 && r.body.card.moves[0].amount_cents === -1500 && !/Alice|@/.test(JSON.stringify(r.body)), r);
    r = await api('POST', '/api/sales/gift-cards/check', { code }); check('sans le demander : pas d\'historique', !r.body.card.moves, r);
    r = await api('GET', '/api/sales/gift-cards/lookup?code=' + scan, null, {}); check('borne : code scanné accepté', r.body.gift && r.body.gift.available_cents === 9000, r);
    const send = (email, h) => api('POST', '/api/sales/gift-cards/send-code', { email }, h);
    r = await send(MAIL, {}); check('renvoyer le code : réservé à l\'équipe', r.status === 401 || r.status === 403, r); r = await send('pasunemail'); check('email invalide : refusé', r.status === 400, r);
    await new Promise((ok) => smtp.listen(0, '127.0.0.1', ok)); r = await api('PUT', '/api/settings', { smtp_host: '127.0.0.1', smtp_port: String(smtp.address().port), smtp_from: 'salon@t218.fr' }, A); check('(email de test branché)', r.status === 200, r);
    r = await send(' Aldin@T218.fr '); const r2 = await send('inconnu@t218.fr'); await wait(1200);
    check('carte ou pas : exactement la même réponse, sans code ni solde', r.status === 200 && r2.status === 200 && JSON.stringify(r.body) === JSON.stringify(r2.body) && JSON.stringify(r.body) === '{"ok":true}', [r, r2]);
    check('un seul email, à l\'adresse de la carte, avec le code', mails.length === 1 && mails[0].to === MAIL && mails[0].body.includes(code) && /90,00/.test(mails[0].body), mails.map((m) => m.to));
    await sell(2000, { recipient_email: 'b@t218.fr', recipient_name: 'Bob' }); await wait(500); r = await api('POST', '/api/sales', { payment_method: 'especes', barber_id: 'b1', items: [{ item_type: 'product', item_name: 'Carte cadeau', unit_price_cents: 1000, quantity: 1, gift_card: true }], gift: { recipient_name: 'Bob', recipient_phone: '0612345678', recipient_email: 'b@t218.fr', top_up: true } }); await wait(500);
    check('emails d\'achat et d\'ajout : QR code joint', mails.length === 3 && mails.every((m) => png(m)), mails.length); check('ajout : la caisse ne reçoit pas de quoi scanner', !r.body.gift.scan && !r.body.gift.bars, r);
    await send(MAIL); await send(MAIL); r = await send(MAIL); check('4e envoi à la même adresse dans l\'heure : bloqué', r.status === 429, r);

    if (!playwright) throw new Error('playwright absent');
    console.log('\n[3] Les codes imprimés, relus');
    b = await playwright.chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const T = async (p, s) => (await p.innerText(s)).replace(/\s+/g, ' ').trim(), snap = (p, n) => SHOT ? p.screenshot({ path: SHOT + '/218-' + n + '.png' }) : null;
    const z = await b.newPage(); await z.addScriptTag({ path: __dirname + '/../../public/vendor/zxing-0.21.3.min.js' });
    const read = (src) => z.evaluate(async (s) => { const i = new Image(); i.src = s; await i.decode(); const h = new Map([[ZXing.DecodeHintType.TRY_HARDER, true]]); try { return (await new ZXing.BrowserMultiFormatReader(h).decodeFromImageElement(i)).getText(); } catch (e) { return 'illisible ' + e; } }, src);
    check('QR code de l\'email : redonne le code de la carte', await read(png(mails[0])) === scan, await read(png(mails[0])));
    const caisse = async (w, h, th, touch) => { const x = await b.newContext({ viewport: { width: w, height: h }, hasTouch: !!touch, isMobile: !!touch, deviceScaleFactor: 2 }), p = await x.newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.addInitScript(() => { window.print = () => {}; });
      await p.goto(U + '/caisse.html?salon=test'); await p.waitForTimeout(1200); await p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); }); await p.waitForTimeout(2500); await p.evaluate((t) => { document.documentElement.dataset.theme = t; doSwitchCaisseTab('caisse'); }, th); await p.waitForTimeout(400); return p; };
    let p = await caisse(1280, 850, 'dark');
    await p.evaluate(() => openGiftCard()); await p.fill('#gc-other', '40'); await p.fill('#gc-name', 'Carla'); await p.fill('#gc-phone', '0612345678'); await p.fill('#gc-email', 'c@t218.fr'); await snap(p, 'vendre'); await p.click('.gc-box > .cc-go'); await p.waitForSelector('.gc-box', { state: 'detached' });
    await p.evaluate(() => pay('especes', undefined, 4000)); await p.waitForSelector('.rgift-bars', { timeout: 8000 }); const cc = await T(p, '.rgift-code'); await p.evaluate(() => document.querySelector('.rgift-bars').scrollIntoView({ block: 'center' })); await snap(p, 'recu');
    const shot = 'data:image/png;base64,' + (await p.locator('.receipt-box').screenshot({ scale: 'device' })).toString('base64'); check('code-barres du reçu à l\'écran : lisible', await read(shot) === S.toScan(cc), await read(shot));
    const raw = await p.evaluate(() => buildReceiptText(currentReceiptCtx.lines, currentReceiptCtx.total, currentReceiptCtx.method, Object.assign({ escpos: true }, currentReceiptCtx, { escpos: true })));
    const job = (await api('POST', '/api/tpe/print', { text: raw, mode: 'escpos' })).body.job_id, hex = sql("SELECT HEX(text) FROM print_jobs WHERE id='" + job + "'"), at = hex.indexOf('1D6B49'); sql("DELETE FROM print_jobs WHERE id='" + job + "'");
    const len = parseInt(hex.substr(at + 6, 2), 16), body = hex.substr(at + 8, len * 2);
    check('ordre d\'impression du code-barres intact jusqu\'au pont (Code 128, 8 paires de chiffres)', at > 0 && len === 10 && body.startsWith('7B43') && body.slice(4).match(/../g).map((x) => String(parseInt(x, 16)).padStart(2, '0')).join('') === S.toScan(cc), body);
    check('imprimante texte : pas de caractères parasites', !/[\x00-\x09\x0B-\x1F]/.test(await p.evaluate(() => buildReceiptText(currentReceiptCtx.lines, currentReceiptCtx.total, currentReceiptCtx.method, Object.assign({}, currentReceiptCtx, { escpos: false })))));

    console.log('\n[4] Voir le solde');
    await p.evaluate(() => { closeReceipt(); }); await p.waitForTimeout(300); const sales = () => sql("SELECT COUNT(*) FROM sales WHERE salon_id='s1'"), n0 = sales();
    await p.click('#pay-gift'); await p.click('.gc-tabs [data-act="balance"]'); await p.waitForSelector('#gc-code'); await snap(p, 'code'); check('« Voir le solde » : on demande le code, curseur prêt', await p.evaluate(() => document.activeElement.id) === 'gc-code' && !/caméra/.test(await T(p, '.gc-box')));
    await p.keyboard.type('ZZZZ9999'); await p.keyboard.press('Enter'); await p.waitForTimeout(500); check('code inconnu : message', /introuvable/.test(await T(p, '.gc-err')), await T(p, '.gc-box'));
    await p.fill('#gc-code', code.slice(0, 4) + ' ' + code.slice(4)); await p.click('[data-act="find"]'); await p.waitForSelector('.gc-bal'); const t1 = await T(p, '.gc-box'); await snap(p, 'solde');
    check('« Il reste à Aldin Test 90,00 € » et l\'historique', /Il reste à Aldin Test 90,00 €/.test(t1) && /T218 Coupe .*−15,00 €/.test(t1) && /Achat de la carte .*\+105,00 €/.test(t1), t1);
    await p.click('.gc-tabs [data-act="balance"]'); await p.waitForSelector('#gc-code'); await p.click('[data-act="lost"]'); await snap(p, 'perdu'); await p.fill('#gc-email', 'rien'); await p.keyboard.press('Enter'); check('email invalide : message', /valide/.test(await T(p, '.gc-err'))); await p.fill('#gc-email', 'c@t218.fr'); const m0 = mails.length; await p.keyboard.press('Enter'); await p.waitForSelector('.gc-sent'); await snap(p, 'envoye'); await wait(700);
    check('code envoyé au client, rien à l\'écran', mails.length === m0 + 1 && mails[m0].to === 'c@t218.fr' && !(await T(p, '.gc-box')).includes(cc), [m0, mails.length]);
    await p.click('.gc-tabs [data-act="sell"]'); await p.waitForSelector('.gc-amounts'); await p.click('.cc-x'); check('rien n\'a été vendu ni débité', sales() === n0 && (await api('POST', '/api/sales/gift-cards/check', { code })).body.card.balance_cents === 9000 && await p.evaluate(() => ticket.length) === 0);
    await p.evaluate(() => { document.activeElement.blur(); }); await p.keyboard.type(scan, { delay: 4 }); await p.keyboard.press('Enter'); await p.waitForSelector('.gc-bal', { timeout: 4000 }); check('scan direct, ticket vide : le solde s\'affiche tout seul', /90,00 €/.test(await T(p, '.gc-bal'))); await p.keyboard.press('Escape'); check('Échap ferme', !(await p.$('.gc-box')));
    await p.evaluate((l) => { ticket = [l]; renderTicket(); document.activeElement.blur(); }, L('Coupe', 2000)); await p.keyboard.type(scan, { delay: 4 }); await p.keyboard.press('Enter'); await p.waitForSelector('[data-pay="cadeau"]', { timeout: 4000 }); check('scan direct, ticket rempli : payer avec cette carte', /Payer 20,00 € avec la carte/.test(await T(p, '.gc-box')));
    await p.click('[data-pay="cadeau"]'); await p.waitForSelector('.receipt-overlay.on .rgive', { timeout: 8000 }); check('payé : reste 70 €', /70,00 €/.test(await T(p, '#receipt-box'))); await p.evaluate(() => { closeReceipt(); }); await p.context().close();

    for (const [w, h, th] of [[820, 1180, 'light'], [390, 780, 'dark']]) {
      p = await caisse(w, h, th, true); await p.evaluate(() => openGiftBalance()); await p.waitForSelector('#gc-code'); check(w + ' : tablette / téléphone : bouton caméra', await p.isVisible('[data-act="cam"]')); await snap(p, 'cam-' + w);
      await p.evaluate((c) => { BarcodeScanner.open = (o) => o.onCode(c); }, scan); await p.click('[data-act="cam"]'); await p.waitForSelector('.gc-bal'); check(w + ' : lu par la caméra : solde, rien ne dépasse', /70,00 €/.test(await T(p, '.gc-bal')) && await p.evaluate(() => { const x = document.querySelector('.gc-box'); return x.scrollWidth <= x.clientWidth && x.getBoundingClientRect().bottom <= innerHeight + 1; })); await snap(p, 'solde-' + w); await p.context().close();
    }
    p = await caisse(1280, 850, 'light'); await p.evaluate(() => { activeBarberId = null; openGiftCard(); }); check('sans coiffeur choisi : on peut quand même voir un solde', await p.isVisible('#gc-code')); await p.context().close();

    console.log('\n[5] Compte client');
    sql(`INSERT INTO clients (id,owner_id,salon_id,name,email,phone,password_hash,email_verified) VALUES ('t218c',(SELECT owner_id FROM salons WHERE id='s1'),'s1','Aldin','${MAIL}','0612345678','x',1); INSERT INTO client_sessions (token,client_id,expires_at) VALUES ('t218tok','t218c',NOW()+INTERVAL 1 DAY);`);
    const x = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 }); p = await x.newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.goto(U + '/compte.html?salon=test'); await p.evaluate(() => { setClientToken('t218tok'); document.documentElement.dataset.theme = 'dark'; }); await p.reload(); await p.waitForTimeout(2200); await p.evaluate(() => document.querySelector('.gift-qr').scrollIntoView({ block: 'center' })); await snap(p, 'compte');
    const q = 'data:image/png;base64,' + (await p.locator('.gift-qr svg').screenshot({ scale: 'device' })).toString('base64'); check('QR code affiché : redonne le code de sa carte', await read(q) === scan, await read(q));
    check('aucune erreur JavaScript', !errs.length, errs);
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); await api('PUT', '/api/settings', { smtp_host: old || '' }, A).catch(() => {}); smtp.close(); clean(); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

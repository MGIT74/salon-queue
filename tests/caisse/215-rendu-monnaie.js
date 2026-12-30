// Paiement en espèces : montant donné, calcul du rendu, « À rendre » en haut du reçu, trace (vente, reçu, ticket imprimé,
// historique). Vrai serveur (3999). Calcul comparé à un calcul de référence sur des milliers de cas.
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 400) + ']')); };
const U = 'http://127.0.0.1:3999', SHOT = process.env.SHOT_DIR;
const clean = () => sql("DELETE si FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.item_name='T215 Coupe'; DELETE FROM sales WHERE salon_id='s1' AND id NOT IN (SELECT sale_id FROM sale_items); DELETE FROM cash_closings WHERE salon_id='s1';");
const last = () => sql("SELECT CONCAT_WS('|',s.payment_method,s.total_price_cents,IFNULL(s.cash_cents,'-'),IFNULL(s.cash_received_cents,'-')) FROM sales s JOIN sale_items si ON si.sale_id=s.id WHERE si.item_name='T215 Coupe' ORDER BY s.ticket_number DESC LIMIT 1");
const n = () => Number(sql("SELECT COUNT(*) FROM sale_items WHERE item_name='T215 Coupe'"));
const post = async (o) => { const r = await fetch(U + '/api/sales', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, body: JSON.stringify(Object.assign({ payment_method: 'especes', items: [{ item_type: 'service', item_id: 'sv1', item_name: 'T215 Coupe', unit_price_cents: 2800, quantity: 1, barber_id: 'b1' }] }, o)) }); return r.status; };
(async () => {
  let b = null; const errs = [];
  try {
    clean();
    console.log('\n[1] Serveur');
    check('montant donné enregistré', await post({ cash_received_cents: 5000 }) < 300 && last() === 'especes|2800|-|5000', last());
    for (const [t, v] of [['trop petit', 2000], ['texte', 'abc'], ['décimal', 2800.5], ['énorme', 99999999999]]) check('valeur absurde (' + t + ') : vente gardée, montant ignoré', await post({ cash_received_cents: v }) < 300 && last() === 'especes|2800|-|-', last());
    check('carte : jamais de montant donné', await post({ payment_method: 'cb', cash_received_cents: 5000 }) < 300 && last() === 'cb|2800|-|-', last());
    check('partagé : comparé à la part en espèces', await post({ payment_method: 'partage', cash_cents: 1000, cash_received_cents: 2000 }) < 300 && last() === 'partage|2800|1000|2000', last());

    if (!playwright) throw new Error('Chromium indisponible');
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim(); b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    const open = async (w, h, theme) => {
      const c = await b.newContext({ viewport: { width: w, height: h } }); if (theme) await c.addInitScript((t) => document.addEventListener('DOMContentLoaded', () => document.documentElement.setAttribute('data-theme', t)), theme);
      const p = await c.newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.addInitScript(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; });
      await p.goto(U + '/caisse.html?salon=test'); await p.waitForTimeout(1200); await p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); }); await p.waitForTimeout(2500);
      await p.evaluate(() => { document.documentElement.dataset.theme = document.documentElement.dataset.theme || 'light'; doSwitchCaisseTab('caisse'); }); await p.waitForTimeout(500); return p;
    };
    const setTicket = (p, cents = 2800) => p.evaluate((c) => { closeReceipt(); ticket = [{ item_type: 'service', item_id: 'sv1', item_name: 'T215 Coupe', unit_price_cents: c, quantity: 1, barber_id: 'b1' }]; ticketDiscount = null; renderTicket(); }, cents);
    const res = (p) => p.evaluate(() => [document.querySelector('.cc-res span').textContent, document.querySelector('.cc-res strong').textContent].join(' ').replace(/\s/g, ' '));
    const T = async (p, s) => (await p.innerText(s)).replace(/\s+/g, ' ');

    console.log('\n[2] Calcul');
    let p = await open(1200, 850, 'dark');
    const calc = await p.evaluate(() => {
      let bad = 0, cases = 0, worst = '';
      for (const c of ['EUR', 'CHF']) { CURRENCY = c; const step = c === 'CHF' ? 5 : 1; for (let v = 0; v <= 30000; v += step) { cases++; const s = CashChange.parts(v).reduce((t, x) => t + x[0] * x[1], 0); if (s !== v || CashChange.parts(v).some((x) => x[1] < 1)) { bad++; worst = c + ' ' + v; } } }
      CURRENCY = 'EUR'; return { bad, cases, worst };
    });
    check('billets + pièces proposés = montant exact (' + calc.cases + ' montants, euros et francs)', calc.bad === 0, calc);
    await setTicket(p); const before = n(); await p.click('#pay-especes');
    check('« Espèces » n\'enregistre plus tout de suite : on demande ce que donne le client', await p.isVisible('.cc-box') && (await p.waitForTimeout(600), n() === before));
    check('au départ : il manque tout, bouton bloqué', await res(p) === 'Il manque 28,00 €' && await p.isDisabled('.cc-go'), await res(p));
    await p.click('[aria-label="Billet de 20 €"]'); await p.click('[aria-label="Billet de 5 €"]'); check('25 € donnés : « Il manque 3,00 € », bloqué', await res(p) === 'Il manque 3,00 €' && await p.isDisabled('.cc-go'), await res(p));
    if (SHOT) await p.screenshot({ path: SHOT + '/cc-manque.png' });
    await p.click('[aria-label="Billet de 5 €"]'); check('deux billets de 5 : « × 2 », à rendre 2,00 €', await res(p) === 'À rendre 2,00 €' && /× 2/.test(await T(p, '[aria-label="Billet de 5 €"]')), await res(p));
    await p.click('.cc-clear'); await p.click('[aria-label="Billet de 50 €"]');
    check('50 € : à rendre 22,00 €, 1 × 20 € + 1 × 2 €', await res(p) === 'À rendre 22,00 €' && await T(p, '.cc-parts') === '1 × 20 € + 1 × 2 €' && await T(p, '.cc-go') === 'Encaisser', await T(p, '.cc-out'));
    if (SHOT) await p.screenshot({ path: SHOT + '/cc-50.png' });
    check('pièces à toucher : seulement 2 € et 1 € ; les centimes restent dans le rendu', await p.evaluate(() => [...document.querySelectorAll('.cc-cash [data-v]')].map((x) => x.dataset.v).join() === '10000,5000,2000,1000,500,200,100' && CashChange.parts(380).map((x) => x.join('x')).join() === '200x1,100x1,50x1,20x1,10x1'));
    check('design sobre : tous les boutons de la même couleur, un seul entouré', await p.evaluate(() => new Set([...document.querySelectorAll('.cc-cash [data-v]')].map((x) => getComputedStyle(x).backgroundColor)).size === 1 && document.querySelectorAll('.cc-cash .on').length === 1));
    await p.click('[aria-label="Pièce de 2 €"]'); await p.click('[aria-label="Pièce de 1 €"]'); check('50 € + 3 € de monnaie : à rendre 25,00 €', await res(p) === 'À rendre 25,00 €', await res(p));
    await p.click('.cc-exact'); check('« Compte juste » : rien à rendre', await res(p) === 'À rendre 0,00 €' && await T(p, '.cc-go') === 'Encaisser', await res(p));
    await p.click('[aria-label="Billet de 50 €"]'); check('billet touché après « Compte juste » : on repart de zéro', await res(p) === 'À rendre 22,00 €', await res(p));
    await p.click('.cc-swap'); for (const k of ['4', '0', ',', '5', '0', '9']) await p.click('.cc-keys [data-k="' + k + '"]'); check('clavier : 40,50 € (2 décimales au plus) : à rendre 12,50 €', await res(p) === 'À rendre 12,50 €', await res(p));
    await p.click('.cc-keys [data-k="del"]'); await p.keyboard.type('7'); check('clavier physique accepté', await res(p) === 'À rendre 12,57 €', await res(p));
    await p.keyboard.type('30176204'); await p.keyboard.press('Enter'); await p.waitForTimeout(300); check('douchette pendant ce temps : rien n\'est encaissé ni ajouté', await p.isVisible('.cc-box') && n() === before && await p.evaluate(() => ticket.length) === 1);
    await p.keyboard.press('Escape'); check('fermer : aucune vente, ticket gardé, on peut recommencer', !(await p.$('.cc-box')) && n() === before && await p.evaluate(() => ticket.length) === 1 && await p.isEnabled('#pay-especes'));

    console.log('\n[3] Encaisser et rendre');
    await p.click('#pay-especes'); await p.click('[aria-label="Billet de 50 €"]'); await p.dblclick('.cc-go'); await p.waitForTimeout(1500);
    check('une seule vente, 50 € notés', n() === before + 1 && last() === 'especes|2800|-|5000', last());
    check('reçu direct, sans étape en plus, « À rendre 22,00 € » en haut', !(await p.$('.cc-overlay')) && await p.isVisible('#receipt-box') && /^À rendre 22,00 €/.test((await T(p, '#receipt-box')).trim()), await T(p, '#receipt-box'));
    if (SHOT) await p.screenshot({ path: SHOT + '/cc-rendre.png' });
    check('reçu : lignes « Reçu » et « Rendu »', /Reçu en espèces 50,00 €.*Rendu 22,00 €/.test(await T(p, '#receipt-box')), await T(p, '#receipt-box'));
    const txt = await p.evaluate(() => buildReceiptText(currentReceiptCtx.lines, currentReceiptCtx.total, currentReceiptCtx.method, currentReceiptCtx)); check('ticket imprimé : « Reçu » et « Rendu », 32 colonnes, sans « À rendre »', !/À rendre/.test(txt) && /Reçu en espèces +50,00 EUR/.test(txt) && /Rendu +22,00 EUR/.test(txt) && txt.split('\n').filter((l) => /^(Re|Ren)/.test(l)).every((l) => l.length === 32), txt);
    await p.emulateMedia({ media: 'print' }); check('impression par le navigateur : « À rendre » masqué', !(await p.isVisible('.rgive'))); await p.emulateMedia({ media: 'screen' });
    await setTicket(p); await p.click('#pay-especes'); await p.click('.cc-exact'); await p.click('.cc-go'); await p.waitForTimeout(1300); check('compte juste : reçu sans « À rendre »', !(await p.$('.rgive')) && last() === 'especes|2800|-|2800' && await p.isVisible('#receipt-box'), last());
    await setTicket(p, 0); await p.click('#pay-especes'); await p.waitForTimeout(1300); check('ticket à 0 € (offert) : rien n\'est demandé', !(await p.$('.cc-box')) && last().startsWith('especes|0|'), last());
    await setTicket(p); await p.click('#pay-especes'); await p.click('.cc-exact'); await p.evaluate(() => { ticket[0].unit_price_cents = 3000; }); const k0 = n(); await p.click('.cc-go'); await p.waitForTimeout(700); check('ticket modifié entre-temps : refusé, on recommence', n() === k0 && /a changé/.test(await p.evaluate(() => document.body.innerText)));

    console.log('\n[4] Espèces + CB');
    await p.route('**/api/tpe/charge', (r) => r.fulfill({ json: { ok: true, success: true, status: 'done', job_id: 'x' } })); await p.route('**/api/tpe/charge/*', (r) => r.fulfill({ json: { ok: true, status: 'done', success: true } }));
    await setTicket(p); await p.click('#pay-partage'); await p.waitForTimeout(400); await p.fill('.modal-overlay .modal-input', '10'); await p.click('#modal-confirm-btn, .modal-overlay .btn-primary'); await p.waitForSelector('.cc-box');
    check('on demande ce qu\'il donne pour la part en espèces (10 €)', /À payer 10,00 €/.test(await T(p, '.cc-out')), await T(p, '.cc-out'));
    await p.click('[aria-label="Billet de 20 €"]'); await p.click('.cc-go'); await p.waitForSelector('.rgive', { timeout: 15000 }).catch(() => {});
    check('après la carte : rendre 10,00 €, tout est noté', /À rendre 10,00 €/.test(await T(p, '.rgive')) && last() === 'partage|2800|1000|2000', last()); await p.evaluate(() => closeReceipt());
    await setTicket(p); await p.click('#pay-cb'); await p.waitForTimeout(400); check('CB seule : rien n\'est demandé', !(await p.$('.cc-box'))); await p.waitForTimeout(2500);

    console.log('\n[5] Historique et écrans');
    await p.evaluate(() => { closeReceipt(); openCaisseHistory(); }); await p.waitForTimeout(1200); check('historique de la caisse : reçu et rendu', /Reçu en espèces 50,00 € · Rendu 22,00 €/.test(await T(p, '#history-list')), await T(p, '#history-list')); await p.context().close();
    for (const [w, h, th] of [[1024, 768, 'light'], [1180, 700, 'dark'], [820, 1180, 'light'], [390, 780, 'dark']]) {
      p = await open(w, h, th); await setTicket(p, 2340); await p.evaluate(() => pay('especes')); await p.click('[aria-label="Billet de 50 €"]');
      const fit = await p.evaluate(() => { const x = document.querySelector('.cc-box'), g = document.querySelector('.cc-go').getBoundingClientRect(), s = document.querySelector('.cc-res strong').getBoundingClientRect(), small = [...x.querySelectorAll('button')].filter((q) => q.offsetParent && q.getBoundingClientRect().height < 44).map((q) => q.textContent); return { over: x.scrollWidth - x.clientWidth, go: g.bottom <= innerHeight && g.top >= 0, res: s.bottom <= innerHeight && s.right <= innerWidth, small }; });
      check(w + ' × ' + h + ' : montant et bouton visibles sans défiler, rien ne dépasse', fit.over <= 0 && fit.go && fit.res && !fit.small.length, fit); if (SHOT) await p.screenshot({ path: SHOT + '/cc-' + w + '.png' });
      await p.click('.cc-go'); await p.waitForSelector('.rgive'); check(w + ' × ' + h + ' : « À rendre » visible en haut du reçu', await p.evaluate(() => { const r = document.querySelector('.rgive').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })); if (SHOT) await p.screenshot({ path: SHOT + '/cc-give-' + w + '.png' }); await p.context().close();
    }
    p = await (await b.newContext({ viewport: { width: 1200, height: 850 } })).newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.goto(U + '/dashboard.html?salon=test'); await p.waitForTimeout(1000); await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2000);
    const d = await p.evaluate(async () => { const r = await api('/api/sales'); caisseSalesDetailItems = r.items; caisseSalesDetailPerPage = 100; caisseSalesDetailPage = 1; renderSalesDetailPage(); return document.getElementById('caisse-sales-detail').textContent.replace(/\s/g, ' '); });
    check('dashboard, détail des ventes : reçu et rendu', /reçu 50,00 €, rendu 22,00 €/.test(d) && /reçu 20,00 €, rendu 10,00 €/.test(d), d);
    check('aucune erreur JavaScript', !errs.length, errs);
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); clean(); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

// Carte de fidélité dans Google Wallet : Marketing, espace client, caisse (scan), mises à jour en arrière-plan.
// Serveur à part (3998) branché sur un FAUX Google (4998) qui vérifie les signatures ; le serveur 3999 reste sans compte Google.
const { execSync, spawn } = require('child_process');
const crypto = require('crypto'), http = require('http'), path = require('path');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 400) + ']')); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await wait(100); } return false; };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SHOT = process.env.SHOT_DIR;

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const jwt = (t) => { const [h, p, s] = t.split('.'); return { ok: crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), publicKey, Buffer.from(s, 'base64url')), claims: JSON.parse(Buffer.from(p, 'base64url')) }; };
const G = { classes: {}, objects: {}, calls: [], down: false, badAuth: 0 };
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
    const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/token') { const j = jwt(new URLSearchParams(b).get('assertion')); return j.ok && /wallet_object\.issuer/.test(j.claims.scope) ? send(200, { access_token: 'jeton', expires_in: 3600 }) : send(400, { error: 'invalid_grant' }); }
    if (req.headers.authorization !== 'Bearer jeton') { G.badAuth++; return send(401, {}); }
    const m = /^\/walletobjects\/v1\/(loyaltyClass|loyaltyObject)(?:\/(.+))?$/.exec(req.url), body = JSON.parse(b);
    G.calls.push({ m: req.method, u: req.url, body });
    if (G.down) return send(503, { error: { message: 'panne' } });
    const store = m[1] === 'loyaltyClass' ? G.classes : G.objects;
    if (req.method === 'POST') { if (store[body.id]) return send(409, {}); if (m[1] === 'loyaltyObject' && !G.classes[body.classId]) return send(400, { error: { message: 'classe absente' } }); store[body.id] = body; return send(200, body); }
    const id = decodeURIComponent(m[2]); if (!store[id]) return send(404, {}); Object.assign(store[id], body); send(200, store[id]);
  });
});
const call = (port) => async (method, url, body, headers) => {
  const r = await fetch('http://127.0.0.1:' + port + url, { method, redirect: 'manual', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' }, headers), body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  return { s: r.status, j, t, h: r.headers };
};
const A = { 'X-Admin-Password': 'adminpw' }, B = { 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, C = { 'X-Client-Token': 't211-jeton' };
const clean = () => sql(`DELETE FROM wallet_passes WHERE salon_id='s1'; DELETE FROM wallet_designs WHERE salon_id='s1'; DELETE FROM loyalty_accounts WHERE client_key LIKE '%t211%'; DELETE FROM client_sessions WHERE token='t211-jeton';
  DELETE FROM clients WHERE id='t211-c'; DELETE si FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.queue_id LIKE 't211%'; DELETE FROM sales WHERE queue_id LIKE 't211%'; DELETE FROM queue WHERE id LIKE 't211%'; DELETE FROM salons WHERE id='t211-s2';`);
const queueRow = (id, name, mail, min) => sql(`INSERT INTO queue (id,salon_id,client_name,email,barber_id,service_id,status,total_price_cents,checkin_at,end_at) VALUES ('${id}','s1','${name}','${mail}','b1','sv1','done',2000,UTC_TIMESTAMP() - INTERVAL ${min} MINUTE,UTC_TIMESTAMP() - INTERVAL ${min} MINUTE)`);

(async () => {
  clean(); sql("DELETE FROM cash_closings WHERE salon_id='s1'");
  await new Promise((r) => fake.listen(4998, r));
  const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '../..'), stdio: 'ignore', env: Object.assign({}, process.env, { DB_HOST: '127.0.0.1', DB_USER: 'sq', DB_PASSWORD: 'sqpass', DB_NAME: 'salonq', PORT: '3998', SETTINGS_ENCRYPTION_KEY: 'testkeytestkeytestkeytestkey123456',
    GOOGLE_WALLET_ISSUER_ID: '3388', GOOGLE_WALLET_KEY: Buffer.from(JSON.stringify({ client_email: 'tbo@test.iam', private_key: privateKey })).toString('base64'), GOOGLE_WALLET_API_BASE: 'http://127.0.0.1:4998', WALLET_SYNC_MS: '300' }) });
  const on = call(3998), off = call(3999), errs = []; let b = null;
  try {
    await until(() => fetch('http://127.0.0.1:3998/').then(() => true, () => false), 30000);
    const card = (await on('GET', '/api/owner/loyalty-cards', null, A)).j.items[0], next = (n) => card.tiers.map((t) => t.points).filter((p) => p > n).sort((x, y) => x - y)[0];
    const bal = (n) => n + (next(n) ? ' / ' + next(n) : '');
    sql(`INSERT INTO clients (id,owner_id,salon_id,name,email,password_hash,email_verified) VALUES ('t211-c','o1','s1','Karim T211','karim@t211.fr','x',1);
      INSERT INTO client_sessions (token,client_id,expires_at) VALUES ('t211-jeton','t211-c',UTC_TIMESTAMP() + INTERVAL 1 DAY);
      INSERT INTO loyalty_accounts (id,owner_id,salon_id,card_id,client_key,client_name,recipient_email,points,activated_at) VALUES ('t211-a','o1','s1','${card.id}','karim@t211.fr','Karim T211','karim@t211.fr',1,NOW());`);
    const pub = (o) => Object.assign({ title: 'Salon Test', color: '#14284B', band: 'rays', logo: PNG, hero: PNG, apple: { icon: PNG, logo: PNG, strip: PNG } }, o);

    console.log('\n[1] Éteint par défaut');
    let r = await on('GET', '/api/client-auth/me', null, C);
    check('compte Google branché mais rien de publié : aucun bouton', r.s === 200 && r.j.wallet.google === false, r.j);
    check('demande de lien refusée proprement', (await on('POST', '/api/client-auth/wallet/google', {}, C)).s === 409);
    check('caisse : pas de bouton de scan', (await on('GET', '/api/owner/wallet-scan', null, B)).j.enabled === false);

    console.log('\n[2] Design');
    check('réservé à l\'admin', (await on('PUT', '/api/owner/wallet-design', pub())).s === 401 && (await on('GET', '/api/owner/wallet-design', null, B)).s === 401);
    for (const [n, o] of [['couleur', { color: 'red' }], ['bandeau', { band: 'x' }], ['nom vide', { title: ' ' }], ['nom trop long', { title: 'x'.repeat(27) }], ['logo SVG', { logo: 'data:image/svg+xml;base64,AAAA' }], ['image absente', { hero: '' }], ['images iPhone absentes', { apple: undefined }], ['bandeau iPhone en JPEG', { apple: { icon: PNG, logo: PNG, strip: 'data:image/jpeg;base64,AAAA' } }], ['image trop lourde', { hero: 'data:image/png;base64,' + 'A'.repeat(2100000) }]])
      check('refusé : ' + n, (await on('PUT', '/api/owner/wallet-design', pub(o), A)).s === 400);
    check('publié', (await on('PUT', '/api/owner/wallet-design', pub(), A)).s === 200);
    check('envoyé à Google', await until(() => G.classes['3388.salon_s1']));
    const k = G.classes['3388.salon_s1'] || {};
    check('nom, couleur, images en https avec version', k.issuerName === 'Salon Test' && k.hexBackgroundColor === '#14284b' && k.reviewStatus === 'UNDER_REVIEW' && /^https:\/\/.+\/api\/wallet\/image\/s1\/logo\?v=1$/.test(k.programLogo.sourceUri.uri) && /bandeau\?v=1$/.test(k.heroImage.sourceUri.uri), k);
    r = await fetch('http://127.0.0.1:3998/api/wallet/image/s1/logo?v=1');
    check('image publique lisible sans connexion', r.status === 200 && r.headers.get('content-type') === 'image/png');
    check('salon inconnu : 404', (await on('GET', '/api/wallet/image/zz/logo')).s === 404);
    r = await off('GET', '/api/client-auth/me', null, C);
    check('sans compte Google (3999) : publié mais aucun bouton', r.j.wallet.google === false && (await off('POST', '/api/client-auth/wallet/google', {}, C)).s === 409);

    console.log('\n[3] Ajout par le client');
    check('le bouton apparaît', (await on('GET', '/api/client-auth/me', null, C)).j.wallet.google === true);
    r = await on('POST', '/api/client-auth/wallet/google', {}, C);
    const link = jwt(((r.j && r.j.url) || '').replace('https://pay.google.com/gp/v/save/', '')), O = '3388.carte_t211-a', obj = () => G.objects[O] || {};
    check('lien officiel signé', link.ok && link.claims.typ === 'savetowallet' && link.claims.aud === 'google' && link.claims.payload.loyaltyObjects[0].id === O, r.j);
    const code = sql("SELECT scan_code FROM wallet_passes WHERE account_id='t211-a'");
    check('carte : points, client, QR de 20 chiffres, récompenses', obj().loyaltyPoints.balance.string === bal(1) && obj().accountName === 'Karim T211' && /^\d{20}$/.test(code) && obj().barcode.value === code && obj().textModulesData.some((t) => t.id === 'recompenses' && t.body.includes(card.tiers[0].label)), obj());
    check('aucun email chez Google', !JSON.stringify(G.calls).includes('karim@t211.fr'));
    await on('POST', '/api/client-auth/wallet/google', {}, C);
    check('deuxième demande : toujours une seule carte', Object.keys(G.objects).length === 1 && sql("SELECT COUNT(*) FROM wallet_passes WHERE salon_id='s1'") === '1');

    console.log('\n[4] Points après paiement');
    const pay = (q) => on('POST', '/api/sales', { payment_method: 'especes', queue_id: q, items: [{ item_type: 'service', item_id: 'sv1', item_name: 'Coupe', unit_price_cents: 2000, quantity: 1, barber_id: 'b1' }] }, B);
    queueRow('t211-q1', 'Karim T211', 'karim@t211.fr', 50);
    r = await pay('t211-q1');
    check('vente faite, 2 points en base', r.s < 300 && sql("SELECT points FROM loyalty_accounts WHERE id='t211-a'") === '2', r.t);
    check('téléphone à jour, avec notification', await until(() => obj().loyaltyPoints.balance.string === bal(2)) && obj().notifyPreference === 'NOTIFY_ON_UPDATE', obj());
    await wait(900); let n = G.calls.length; await wait(1200);
    check('rien ne change : aucun appel à Google', G.calls.length === n, G.calls.slice(n));
    G.down = true; queueRow('t211-q2', 'Karim T211', 'karim@t211.fr', 45);
    const t0 = Date.now(); r = await pay('t211-q2');
    check('Google en panne : la vente passe normalement', r.s < 300 && Date.now() - t0 < 1500 && sql("SELECT points FROM loyalty_accounts WHERE id='t211-a'") === '3', r.t);
    check('échec noté, nouvel essai prévu', await until(() => sql("SELECT next_try IS NOT NULL AND last_error LIKE '%503%' FROM wallet_passes WHERE account_id='t211-a'") === '1'));
    n = G.calls.length; await wait(1000); check('pas d\'insistance pendant la panne', G.calls.length === n);
    r = await on('POST', '/api/client-auth/wallet/google', {}, C); check('ajout pendant la panne : message clair', r.s === 502 && /Réessayez/.test(r.j.error), r.j);
    G.down = false; sql("UPDATE wallet_passes SET next_try = UTC_TIMESTAMP() WHERE account_id='t211-a'");
    check('Google revenu : points rattrapés', await until(() => obj().loyaltyPoints.balance.string === bal(3)) && await until(() => sql("SELECT attempts FROM wallet_passes WHERE account_id='t211-a'") === '0'));

    console.log('\n[5] Scan et liens');
    queueRow('t211-q3', 'Karim T211', 'karim@t211.fr', 2);
    r = await on('GET', '/api/owner/wallet-scan/' + code, null, B);
    check('client reconnu, avec son passage', r.s === 200 && r.j.client_name === 'Karim T211' && r.j.points === 3 && r.j.queue_ids.includes('t211-q3'), r.j);
    check('scan sans connexion refusé, code inconnu 404', (await on('GET', '/api/owner/wallet-scan/' + code)).s === 401 && (await on('GET', '/api/owner/wallet-scan/00000000000000000000', null, B)).s === 404);
    sql("INSERT INTO salons (id,owner_id,name,slug) VALUES ('t211-s2','o1','Autre','t211-autre')");
    r = await on('GET', '/api/owner/wallet-scan/' + code, null, Object.assign({}, A, { 'X-Salon-Slug': 't211-autre' }));
    check('carte d\'un autre salon : refusée', r.s === 409 && /autre salon/.test(r.j.error), r.j);
    const tok = sql("SELECT link_token FROM wallet_passes WHERE account_id='t211-a'");
    r = await on('GET', '/api/wallet/google/' + tok); check('lien de l\'email : renvoie vers Google', r.s === 302 && r.h.get('location').startsWith('https://pay.google.com/gp/v/save/'), r.s);
    r = await on('GET', '/api/wallet/google/' + 'a'.repeat(32)); check('lien inconnu : page claire', r.s === 404 && /plus valable/.test(r.t));

    console.log('\n[6] Écrans');
    if (playwright) {
      const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
      b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
      const page = async (o, url) => { const c = await b.newContext(o); const p = await c.newPage(); p.on('pageerror', (e) => errs.push(url + ' ' + e.message)); await p.goto('http://127.0.0.1:3998' + url); await p.waitForTimeout(1200); return p; };
      const shot = async (p, f, s) => { if (SHOT) await (s ? p.locator(s) : p).screenshot({ path: SHOT + '/' + f + '.png' }); };
      let p = await page({ viewport: { width: 1280, height: 950 } }, '/dashboard.html?salon=test');
      await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2500); await p.evaluate(() => setActiveTab('marketing')); await p.waitForTimeout(1500);
      const st = () => p.evaluate(() => ({ t: document.querySelector('.wd-status').textContent, b: document.querySelector('.wd-publish').textContent, dis: document.querySelector('.wd-publish').disabled }));
      check('Marketing : design publié relu', /Publiée\. Android : 1 carte\. iPhone : compte Apple pas encore branché/.test((await st()).t) && (await st()).dis && await p.inputValue('#wd-title') === 'Salon Test' && await p.getAttribute('[data-color="#14284b"]', 'aria-pressed') === 'true', await st());
      await p.click('[data-band="image"]').catch(() => {});
      await p.setInputFiles('#wallet-box input[type=file]', path.join(__dirname, '../../public/vendor/add-to-google-wallet.png')); await p.waitForTimeout(500);
      await p.click('[data-color="#5c1622"]'); await p.fill('#wd-title', 'Barber T211');
      check('image, couleur, nom : aperçu en direct, « Publier » actif', await p.evaluate(() => /data:image\/jpeg/.test(document.querySelector('.wd-hero').style.backgroundImage) && document.querySelector('.wd-name').textContent === 'Barber T211' && document.querySelector('.wd-pos').offsetParent !== null) && !(await st()).dis, await st());
      await shot(p, 'w-marketing', '#wallet-box');
      await p.click('.wd-publish');
      check('publié depuis l\'écran, cartes mises à jour (version 2)', await until(() => G.classes['3388.salon_s1'].programName === 'Barber T211' && /v=2$/.test(G.classes['3388.salon_s1'].heroImage.sourceUri.uri)));
      check('bandeau 1032 x 336, logo 660 x 660', await p.evaluate(async () => { const s = async (w) => { const i = new Image(); i.src = '/api/wallet/image/s1/' + w + '?t=1'; await i.decode(); return i.width + 'x' + i.height; }; return (await s('bandeau')) + ' ' + (await s('logo')); }) === '1032x336 660x660');
      await p.setViewportSize({ width: 390, height: 800 }); await p.waitForTimeout(400);
      check('téléphone : rien ne dépasse', await p.evaluate(() => { const x = document.getElementById('wallet-box'); return x.scrollWidth <= x.clientWidth + 1; })); await shot(p, 'w-marketing-tel', '#wallet-box');

      const UA = { a: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36', i: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1' };
      for (const [n2, ua, want] of [['Android', UA.a, true], ['iPhone', UA.i, false]]) {
        const c = await b.newContext({ viewport: { width: 390, height: 820 }, userAgent: ua }); await c.addInitScript(() => { localStorage.setItem('client_token:test', 't211-jeton'); localStorage.setItem('client_token', 't211-jeton'); });
        const q = await c.newPage(); q.on('pageerror', (e) => errs.push('compte ' + e.message)); let went = ''; await q.route('https://pay.google.com/**', (x) => { went = x.request().url(); x.fulfill({ body: 'ok' }); });
        await q.goto('http://127.0.0.1:3998/compte.html?salon=test'); await q.waitForTimeout(2500);
        const v = await q.evaluate(() => !!document.getElementById('wallet-google').offsetParent && document.querySelector('#wallet-google img').naturalWidth > 0);
        check('espace client ' + n2 + ' : bouton ' + (want ? 'visible' : 'caché'), v === want);
        if (want && v) { await shot(q, 'w-client'); await q.click('#wallet-google'); check('le bouton ouvre Google Wallet', await until(() => went)); }
      }

      sql("DELETE FROM queue WHERE salon_id='s1' AND status='done' AND paid_at IS NULL AND id NOT LIKE 't211%'");
      p = await page({ viewport: { width: 1200, height: 850 } }, '/caisse.html?salon=test');
      await p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); }); await p.waitForTimeout(2500);
      await p.evaluate(() => doSwitchCaisseTab('caisse')); await p.waitForTimeout(800); await p.click('#cat-tab-pending'); await p.waitForTimeout(800);
      check('caisse : bouton « Scanner une carte de fidélité »', await p.isVisible('#wallet-scan-btn')); await shot(p, 'w-caisse');
      const scan = async (c) => { await p.evaluate(() => focusScanCatcher()); await p.keyboard.type(c); await p.keyboard.press('Enter'); await p.waitForTimeout(900); };
      await scan(code);
      check('douchette : client et points affichés', /Karim T211[\s\S]*3 points/.test(await p.innerText('.modal-overlay')), await p.innerText('.modal-overlay').catch(() => '')); await shot(p, 'w-scan');
      await p.click('#ws-go').catch(() => {}); await p.waitForTimeout(500);
      check('« Encaisser » charge son ticket', await p.evaluate(() => ticketQueueId) === 't211-q3');
      await scan(code); check('ticket déjà en cours : jamais écrasé', !(await p.$('#ws-go')) && /ticket en cours/.test(await p.innerText('.modal-overlay'))); await p.click('#ws-close'); await p.waitForTimeout(300);
      await p.evaluate(() => { catalog.products.push({ id: 'px', barcode: '3017620422003', name: 'Produit scanné', price_cents: 500 }); });
      await scan('3017620422003'); check('code-barres produit : comme avant', await p.evaluate(() => ticket.some((l) => l.item_id === 'px')));
      await scan('999'); check('code inconnu : message produit habituel', /Aucun produit ne correspond/.test(await p.evaluate(() => document.body.innerText)));
      p = await page({ viewport: { width: 1200, height: 850 } }, '/agenda.html?salon=test');
      check('page Agenda : s\'ouvre sans erreur, sans bouton de scan (pas d\'encaissement)', !(await p.isVisible('#wallet-scan-btn')));
      check('aucune erreur JavaScript', !errs.length, errs);
    }

    console.log('\n[7] Récompenses, désactivation, arrêt');
    n = G.calls.length; await on('PUT', '/api/owner/loyalty-cards/' + card.id, Object.assign({}, card, { items: undefined, scope_all: true }), A);
    check('paliers modifiés : cartes renvoyées', await until(() => G.calls.slice(n).some((x) => x.u.includes('loyaltyObject'))));
    sql("UPDATE loyalty_accounts SET activated_at=NULL WHERE id='t211-a'"); check('carte désactivée : grisée', await until(() => obj().state === 'INACTIVE'));
    check('scan d\'une carte désactivée : refusé', (await on('GET', '/api/owner/wallet-scan/' + code, null, B)).s === 409);
    sql("UPDATE loyalty_accounts SET activated_at=NOW() WHERE id='t211-a'"); check('réactivée : de nouveau active', await until(() => obj().state === 'ACTIVE'));
    await on('POST', '/api/owner/wallet-design/disable', {}, A);
    check('plus proposée : bouton retiré, points intacts', (await on('GET', '/api/client-auth/me', null, C)).j.wallet.google === false && sql("SELECT points FROM loyalty_accounts WHERE id='t211-a'") === '3');
    sql("UPDATE loyalty_accounts SET points=4 WHERE id='t211-a'"); check('les cartes déjà ajoutées suivent toujours', await until(() => obj().loyaltyPoints.balance.string === bal(4)));
    sql("DELETE FROM loyalty_accounts WHERE id='t211-a'"); check('compte supprimé : carte grisée puis oubliée', await until(() => obj().state === 'INACTIVE' && sql("SELECT COUNT(*) FROM wallet_passes WHERE account_id='t211-a'") === '0'));
    check('jamais d\'appel sans autorisation', G.badAuth === 0);
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); srv.kill(); fake.close(); clean(); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

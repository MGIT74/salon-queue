// Carte de fidélité dans Apple Wallet : fichier .pkpass (signature vérifiée par OpenSSL), abonnement des iPhone, signaux de
// mise à jour. Serveur à part (3998), certificats fabriqués ici, FAUX service de notifications d'Apple (4997).
const { execSync, spawn } = require('child_process');
const crypto = require('crypto'), http2 = require('http2'), fs = require('fs'), os = require('os'), path = require('path');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 500) + ']')); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await wait(100); } return false; };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SHOT = process.env.SHOT_DIR, T = fs.mkdtempSync(path.join(os.tmpdir(), 't212-')), ROOT = path.join(__dirname, '../..');
const sh = (c, cwd = T) => execSync(c, { cwd, stdio: 'pipe' }).toString();

const A = { sent: [], code: 200 };
const fake = http2.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { A.sent.push({ path: req.url, topic: req.headers['apns-topic'], b }); res.writeHead(A.code); res.end(A.code === 200 ? '' : '{"reason":"x"}'); }); });
const H = 'http://127.0.0.1:3998';
const call = async (method, url, body, headers) => {
  const r = await fetch(H + url, { method, redirect: 'manual', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' }, headers), body: body ? JSON.stringify(body) : undefined });
  const buf = Buffer.from(await r.arrayBuffer()); let j = null; try { j = JSON.parse(buf); } catch (e) {}
  return { s: r.status, j, buf, t: buf.toString(), type: r.headers.get('content-type') };
};
const ADM = { 'X-Admin-Password': 'adminpw' }, B = { 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, C = { 'X-Client-Token': 't212-jeton' };
const clean = () => sql(`DELETE FROM wallet_passes WHERE salon_id='s1'; DELETE FROM wallet_designs WHERE salon_id='s1'; DELETE FROM loyalty_accounts WHERE client_key LIKE '%t212%'; DELETE FROM client_sessions WHERE token='t212-jeton';
  DELETE FROM clients WHERE id='t212-c'; DELETE si FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.queue_id LIKE 't212%'; DELETE FROM sales WHERE queue_id LIKE 't212%'; DELETE FROM queue WHERE id LIKE 't212%';`);
/** Ouvre un .pkpass : unzip réel, empreintes du manifeste, signature vérifiée par OpenSSL. */
function open(buf) {
  const d = fs.mkdtempSync(path.join(T, 'p-')); fs.writeFileSync(d + '/c.zip', buf); sh('unzip -tq c.zip && unzip -q c.zip', d);
  const man = JSON.parse(fs.readFileSync(d + '/manifest.json')), files = fs.readdirSync(d).filter((f) => !['c.zip', 'manifest.json', 'signature'].includes(f));
  let signed = false; try { sh('openssl smime -verify -inform DER -in signature -content manifest.json -CAfile ../ca.pem -purpose any -out /dev/null 2>&1', d); signed = true; } catch (e) { signed = String(e.stdout || e.message); }
  return { pass: JSON.parse(fs.readFileSync(d + '/pass.json')), files, signed, hashes: files.length === Object.keys(man).length && files.every((f) => man[f] === crypto.createHash('sha1').update(fs.readFileSync(d + '/' + f)).digest('hex')) };
}

(async () => {
  clean(); sql("DELETE FROM cash_closings WHERE salon_id='s1'");
  // Fausse autorité Apple + certificat « Pass Type ID », préparés avec NOTRE script (scripts/apple-wallet.sh).
  sh('openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 30 -subj "/CN=Faux WWDR/O=Apple Inc." 2>/dev/null; openssl x509 -in ca.pem -outform DER -out AppleWWDRCAG4.cer');
  sh('sh "' + ROOT + '/scripts/apple-wallet.sh" demande');
  const issue = (days, out) => sh('openssl x509 -req -in demande.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days ' + days + ' -outform DER -out ' + out + ' -subj "/UID=pass.fr.test.fidelite/CN=Pass Type ID/OU=TEAM123456/O=Test" 2>&1 || true');
  issue(365, 'pass.cer');
  if (!fs.existsSync(T + '/pass.cer') || !fs.statSync(T + '/pass.cer').size) { sh('openssl req -new -key cle-wallet.pem -subj "/UID=pass.fr.test.fidelite/CN=Pass Type ID/OU=TEAM123456/O=Test" -out d2.csr; openssl x509 -req -in d2.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 365 -outform DER -out pass.cer 2>/dev/null'); }
  sh('sh "' + ROOT + '/scripts/apple-wallet.sh" final pass.cer');
  const PEM = fs.readFileSync(T + '/APPLE_WALLET_PEM.txt', 'utf8');
  await new Promise((r) => fake.listen(4997, r));
  const env = Object.assign({}, process.env, { DB_HOST: '127.0.0.1', DB_USER: 'sq', DB_PASSWORD: 'sqpass', DB_NAME: 'salonq', PORT: '3998', SETTINGS_ENCRYPTION_KEY: 'testkeytestkeytestkeytestkey123456', APPLE_WALLET_PEM: PEM, APPLE_WALLET_PUSH_BASE: 'http://127.0.0.1:4997', WALLET_SYNC_MS: '300' });
  const srv = spawn('node', ['server.js'], { cwd: ROOT, stdio: 'ignore', env }), errs = []; let b = null;
  try {
    await until(() => fetch(H + '/').then(() => true, () => false), 30000);
    const conf = (p) => JSON.parse(execSync('node -e "const c=require(\'./src/lib/appleWallet\').appleConfig();console.log(JSON.stringify(c&&{p:c.passType,t:c.team}));process.exit()"', { cwd: ROOT, env: Object.assign({}, env, { APPLE_WALLET_PEM: p }), stdio: ['ignore', 'pipe', 'ignore'] }).toString());
    const pemText = Buffer.from(PEM, 'base64').toString(), blocks = pemText.match(/-----BEGIN[\s\S]+?-----END [A-Z ]+-----/g);
    console.log('\n[1] Certificat');
    check('préparé par le script, lu par le serveur', JSON.stringify(conf(PEM)) === '{"p":"pass.fr.test.fidelite","t":"TEAM123456"}', conf(PEM));
    check('sans certificat intermédiaire, sans clé ou illisible : fonction éteinte, pas de plantage', conf(blocks[0] + '\n' + blocks[1]) === null && conf(blocks[0] + '\n' + blocks[2]) === null && conf('abc') === null);

    const card = (await call('GET', '/api/owner/loyalty-cards', null, ADM)).j.items[0], next = (n) => card.tiers.map((t) => t.points).filter((p) => p > n).sort((x, y) => x - y)[0], bal = (n) => n + (next(n) ? ' / ' + next(n) : '');
    sql(`INSERT INTO clients (id,owner_id,salon_id,name,email,password_hash,email_verified) VALUES ('t212-c','o1','s1','Zoé T212','zoe@t212.fr','x',1); INSERT INTO client_sessions (token,client_id,expires_at) VALUES ('t212-jeton','t212-c',UTC_TIMESTAMP() + INTERVAL 1 DAY);
      INSERT INTO loyalty_accounts (id,owner_id,salon_id,card_id,client_key,client_name,recipient_email,points,activated_at) VALUES ('t212-a','o1','s1','${card.id}','zoe@t212.fr','Zoé T212','zoe@t212.fr',1,NOW());`);

    console.log('\n[2] Ajout');
    let r = await call('GET', '/api/client-auth/me', null, C);
    check('rien de publié : aucun bouton', r.j.wallet.apple === false && (await call('POST', '/api/client-auth/wallet/apple', {}, C)).s === 409);
    const pub = { title: 'Salon Test', color: '#ffd21f', band: 'rays', logo: PNG, hero: PNG, apple: { icon: PNG, logo: PNG, strip: PNG } };
    check('publié', (await call('PUT', '/api/owner/wallet-design', pub, ADM)).s === 200);
    r = await call('GET', '/api/client-auth/me', null, C); check('bouton Apple proposé, pas Google (non branché)', r.j.wallet.apple === true && r.j.wallet.google === false, r.j.wallet);
    sql("UPDATE wallet_designs SET apple_strip=NULL WHERE salon_id='s1'"); check('design publié avant l\'iPhone : pas de bouton tant qu\'on ne republie pas', (await call('GET', '/api/client-auth/me', null, C)).j.wallet.apple === false);
    await call('PUT', '/api/owner/wallet-design', pub, ADM);
    const url = (await call('POST', '/api/client-auth/wallet/apple', {}, C)).j.url; r = await call('GET', url);
    check('fichier reçu avec le type attendu par l\'iPhone', r.s === 200 && r.type === 'application/vnd.apple.pkpass', r.t.slice(0, 200));
    let k = open(r.buf), P = k.pass; const code = sql("SELECT scan_code FROM wallet_passes WHERE account_id='t212-a'"), tok = P.authenticationToken;
    check('zip valide, empreintes justes', k.hashes, k.files); check('signature acceptée par OpenSSL', k.signed === true, k.signed);
    check('images obligatoires', ['icon.png', 'icon@2x.png', 'logo.png', 'strip@2x.png'].every((f) => k.files.includes(f)), k.files);
    check('contenu : type, équipe, points, client, QR, https', P.passTypeIdentifier === 'pass.fr.test.fidelite' && P.teamIdentifier === 'TEAM123456' && P.storeCard.headerFields[0].value === bal(1) && P.storeCard.secondaryFields[0].value === 'Zoé T212' && P.barcodes[0].message === code && /^https:\/\/.+\/api\/wallet\/apple$/.test(P.webServiceURL) && P.voided === false, P);
    check('couleurs lisibles (texte foncé sur jaune), récompenses au dos', P.backgroundColor === 'rgb(255, 210, 31)' && P.foregroundColor === 'rgb(23, 23, 26)' && P.storeCard.backFields.some((f) => f.value.includes(card.tiers[0].label)));
    check('email du client absent du fichier', !JSON.stringify(P).includes('zoe@t212.fr'));
    check('lien inconnu : page claire', /plus valable/.test((await call('GET', '/api/wallet/apple/' + 'a'.repeat(32))).t));

    console.log('\n[3] iPhone abonné et mises à jour');
    const V = '/api/wallet/apple/v1', reg = V + '/devices/dev1/registrations/pass.fr.test.fidelite', AU = { Authorization: 'ApplePass ' + tok }, bad = { Authorization: 'ApplePass ' + 'b'.repeat(32) }, TK = 'ab'.repeat(32);
    check('abonnement : jeton faux refusé, puis 201, puis 200', (await call('POST', reg + '/t212-a', { pushToken: TK }, bad)).s === 401 && (await call('POST', reg + '/t212-a', { pushToken: TK }, AU)).s === 201 && (await call('POST', reg + '/t212-a', { pushToken: TK }, AU)).s === 200);
    check('jeton de notification farfelu refusé', (await call('POST', reg + '/t212-a', { pushToken: '../x' }, AU)).s === 400);
    check('carte protégée par son jeton', (await call('GET', V + '/passes/pass.fr.test.fidelite/t212-a', null, bad)).s === 401 && (await call('GET', V + '/passes/pass.fr.test.fidelite/t212-a')).s === 401);
    r = await call('GET', reg); const tag = r.j && r.j.lastUpdated; check('liste des cartes', r.s === 200 && r.j.serialNumbers[0] === 't212-a');
    check('rien de neuf : 204', (await call('GET', reg + '?passesUpdatedSince=' + tag)).s === 204);
    await wait(900); check('rien ne change : aucun signal', A.sent.length === 0, A.sent);
    sql("INSERT INTO queue (id,salon_id,client_name,email,barber_id,service_id,status,total_price_cents,checkin_at,end_at) VALUES ('t212-q1','s1','Zoé T212','zoe@t212.fr','b1','sv1','done',2000,UTC_TIMESTAMP(),UTC_TIMESTAMP())");
    r = await call('POST', '/api/sales', { payment_method: 'especes', queue_id: 't212-q1', items: [{ item_type: 'service', item_id: 'sv1', item_name: 'Coupe', unit_price_cents: 2000, quantity: 1, barber_id: 'b1' }] }, B);
    check('paiement : un seul signal, vide, au bon sujet', r.s < 300 && await until(() => A.sent.length) && (await wait(800), A.sent.length === 1) && A.sent[0].path === '/3/device/' + TK && A.sent[0].topic === 'pass.fr.test.fidelite' && A.sent[0].b === '{}', A.sent);
    check('l\'iPhone voit la carte changée', (await call('GET', reg + '?passesUpdatedSince=' + tag)).j.serialNumbers[0] === 't212-a');
    const get = async () => open((await call('GET', V + '/passes/pass.fr.test.fidelite/t212-a', null, AU)).buf);
    k = await get(); check('et reçoit les 2 points, signés', k.signed === true && k.pass.storeCard.headerFields[0].value === bal(2) && /%@/.test(k.pass.storeCard.headerFields[0].changeMessage), k.pass.storeCard);
    // Deuxième appareil qui télécharge juste après un changement : le premier est prévenu quand même.
    sql("UPDATE loyalty_accounts SET points=3 WHERE id='t212-a'"); let n = A.sent.length; await call('GET', url); check('deuxième téléchargement : le premier iPhone est prévenu', await until(() => A.sent.length > n));
    A.code = 503; n = A.sent.length; sql("UPDATE loyalty_accounts SET points=4 WHERE id='t212-a'");
    check('Apple en panne : nouvel essai prévu, sans insister', await until(() => sql("SELECT apple_push=1 AND apple_next_try IS NOT NULL FROM wallet_passes WHERE account_id='t212-a'") === '1') && (await wait(900), A.sent.length === n + 1), A.sent.length - n);
    A.code = 200; sql("UPDATE wallet_passes SET apple_next_try=UTC_TIMESTAMP() WHERE account_id='t212-a'"); check('Apple revenu : signal envoyé', await until(() => sql("SELECT apple_push FROM wallet_passes WHERE account_id='t212-a'") === '0'));
    n = A.sent.length; await call('PUT', '/api/owner/wallet-design', Object.assign({}, pub, { title: 'Nouveau nom' }), ADM); check('nouveau design : envoyé aux cartes installées', await until(() => A.sent.length > n) && (await get()).pass.logoText === 'Nouveau nom');
    n = A.sent.length; await call('PUT', '/api/owner/loyalty-cards/' + card.id, Object.assign({}, card, { items: undefined, scope_all: true }), ADM); check('récompenses modifiées : envoyées', await until(() => A.sent.length > n));

    console.log('\n[4] Caisse et écrans');
    check('scan : même code, même client', (await call('GET', '/api/owner/wallet-scan/' + code, null, B)).j.client_name === 'Zoé T212' && (await call('GET', '/api/owner/wallet-scan', null, B)).j.enabled === true);
    if (playwright) {
      const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
      b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
      const c = await b.newContext({ viewport: { width: 390, height: 820 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1' });
      await c.addInitScript(() => { localStorage.setItem('client_token:test', 't212-jeton'); localStorage.setItem('client_token', 't212-jeton'); });
      let p = await c.newPage(); p.on('pageerror', (e) => errs.push(e.message)); let went = ''; p.on('request', (q) => { if (/\/api\/wallet\/apple\/[0-9a-f]{32}$/.test(q.url())) went = q.url(); });
      await p.goto(H + '/compte.html?salon=test'); await p.waitForTimeout(2500);
      check('iPhone : seul le bouton Apple', await p.isVisible('#wallet-apple') && !(await p.isVisible('#wallet-google'))); if (SHOT) await p.screenshot({ path: SHOT + '/a-client.png' });
      await p.click('#wallet-apple').catch(() => {}); check('le bouton ouvre la carte', await until(() => went));
      p = await (await b.newContext({ viewport: { width: 1440, height: 950 } })).newPage(); p.on('pageerror', (e) => errs.push(e.message));
      await p.goto(H + '/dashboard.html?salon=test'); await p.waitForTimeout(1000); await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2500); await p.evaluate(() => setActiveTab('marketing')); await p.waitForTimeout(1500);
      check('Marketing : aperçus Android et iPhone, état', await p.locator('.wd-card').count() === 2 && /iPhone : 1 carte\..*Google pas encore branché/.test(await p.innerText('.wd-status')), await p.innerText('.wd-status'));
      await p.click('[data-color="#14284b"]'); await p.click('[data-band="stripes"]'); if (SHOT) await p.locator('#wallet-box').screenshot({ path: SHOT + '/a-marketing.png' });
      await p.click('.wd-publish'); check('publié depuis l\'écran, images iPhone aux bonnes tailles', await until(async () => {
        if (sql("SELECT color FROM wallet_designs WHERE salon_id='s1'") !== '#14284b') return false;
        const size = (col) => { const x = Buffer.from(sql('SELECT ' + col + " FROM wallet_designs WHERE salon_id='s1'").split(',')[1], 'base64'); return x.readUInt32BE(16) + 'x' + x.readUInt32BE(20); };
        return size('apple_icon') === '87x87' && size('apple_logo') === '100x100' && size('apple_strip') === '750x244';
      }));
      for (const w of [1100, 390]) { await p.setViewportSize({ width: w, height: 850 }); await p.waitForTimeout(300); check('largeur ' + w + ' : rien ne dépasse', await p.evaluate(() => { const x = document.getElementById('wallet-box'); return x.scrollWidth <= x.clientWidth + 1; })); }
      sql("UPDATE wallet_designs SET apple_strip=NULL WHERE salon_id='s1'"); await p.evaluate(() => loadWalletDesign()); await p.waitForTimeout(800);
      check('ancien design : invite à republier, bouton actif', /Publiez à nouveau/.test(await p.innerText('.wd-status')) && await p.isEnabled('.wd-publish')); await p.click('.wd-publish'); await p.waitForTimeout(1500);
      check('aucune erreur JavaScript', !errs.length, errs);
    }

    console.log('\n[5] Fin de vie');
    sql("UPDATE loyalty_accounts SET activated_at=NULL WHERE id='t212-a'"); check('désactivée : grisée', await until(async () => sql("SELECT apple_state LIKE '4|0|%' FROM wallet_passes WHERE account_id='t212-a'") === '1') && (await get()).pass.voided === true && (await call('GET', url)).s === 404);
    sql("UPDATE loyalty_accounts SET activated_at=NOW() WHERE id='t212-a'"); await call('POST', '/api/owner/wallet-design/disable', {}, ADM);
    check('plus proposée : plus de nouvel ajout, la carte installée suit', (await call('GET', url)).s === 409 && (await get()).pass.voided === false);
    n = A.sent.length; sql("DELETE FROM loyalty_accounts WHERE id='t212-a'"); check('compte supprimé : iPhone prévenu, carte grisée', await until(() => A.sent.length > n) && (await get()).pass.voided === true);
    A.code = 410; sql("UPDATE wallet_passes SET apple_push=1 WHERE account_id='t212-a'"); check('iPhone disparu (410) : oublié', await until(() => sql("SELECT COUNT(*) FROM wallet_apple_devices WHERE account_id='t212-a'") === '0'));
    A.code = 200; await call('POST', reg + '/t212-a', { pushToken: TK }, AU); check('carte retirée de l\'iPhone : désabonnement', (await call('DELETE', reg + '/t212-a', null, AU)).s === 200 && sql("SELECT COUNT(*) FROM wallet_apple_devices WHERE account_id='t212-a'") === '0');
    check('journal de l\'iPhone accepté', (await call('POST', V + '/log', { logs: ['test'] })).s === 200);
  } catch (e) { check('déroulé sans exception', false, e.stack + (e.stderr || '')); }
  finally { if (b) await b.close(); srv.kill(); fake.close(); clean(); fs.rmSync(T, { recursive: true, force: true }); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

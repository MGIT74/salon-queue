// Erreurs vues dans Super Admin > Erreurs :
//  1) inscription envoyée deux fois en même temps -> « Duplicate entry ... uniq_salon_client_email » (500) :
//     maintenant 409 « Un compte existe déjà avec cet email », un seul compte créé ; bouton bloqué pendant l'envoi.
//  2) produit au nom long -> « Data too long for column 'id' » (products.id = 36 caractères) : maintenant créé.
// Vraie base + vrai serveur (port 3999).
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_USER = process.env.DB_USER || 'sq';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'sqpass';
process.env.DB_NAME = process.env.DB_NAME || 'salonq';
process.env.SETTINGS_ENCRYPTION_KEY = process.env.SETTINGS_ENCRYPTION_KEY || 'testkeytestkeytestkeytestkey123456';
const fs = require('fs'), path = require('path');
const { pool } = require(path.join(__dirname, '../../src/db'));
const BASE = 'http://127.0.0.1:3999';
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 200) + ']' : '')); };
const post = (url, body, headers) => fetch(BASE + url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' }, headers || {}), body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const EMAIL = 't193-double@test.fr';
const NAMES = ['Shampoing anti-pelliculaire professionnel 250 ml', 'Shampoing anti-pelliculaire professionnel 500 ml'];

(async () => {
  const clean = async () => {
    await pool.query('DELETE FROM clients WHERE email = ?', [EMAIL]);
    await pool.query('DELETE FROM products WHERE salon_id = ? AND name IN (?)', ['s1', NAMES]);
  };
  try {
    await clean();
    console.log('\n[1] Inscription envoyée deux fois en même temps');
    const body = { name: 'Double Clic', email: EMAIL, phone: '0611223344', password: 'secret123', accept_terms: true };
    const rs = await Promise.all([post('/api/client-auth/signup', body, { 'X-Forwarded-For': '10.1.93.1' }), post('/api/client-auth/signup', body, { 'X-Forwarded-For': '10.1.93.2' })]);
    const st = rs.map((r) => r.status).sort().join(',');
    check('une réussit, l\'autre « compte existe déjà » (jamais 500)', !rs.some((r) => r.status >= 500) && rs.some((r) => r.status === 200 || r.status === 201) && rs.some((r) => r.status === 409), st + ' ' + JSON.stringify(rs.map((r) => r.body.error || 'ok')));
    const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM clients WHERE email = ?', [EMAIL]);
    check('un seul compte créé', Number(n.n) === 1, n.n);
    const compte = fs.readFileSync(path.join(__dirname, '../../public/compte.html'), 'utf8');
    check('page compte : bouton bloqué pendant l\'envoi', /if \(signupBusy\) return;/.test(compte) && /goBtn\.disabled = true/.test(compte) && /catch\(function \(e\) \{ done\(\);/.test(compte));

    console.log('\n[2] Produit au nom long');
    const a = await post('/api/catalog/products', { name: NAMES[0], price_cents: 1500 }, { 'X-Admin-Password': 'adminpw' });
    const b = await post('/api/catalog/products', { name: NAMES[1], price_cents: 2500 }, { 'X-Admin-Password': 'adminpw' });
    check('nom long : produit créé', a.status === 200 && a.body.ok, a.status + ' ' + JSON.stringify(a.body));
    check('deuxième nom long au même début : créé aussi (id différent)', b.status === 200 && b.body.ok, b.status + ' ' + JSON.stringify(b.body));
    const [rows] = await pool.query('SELECT id, name FROM products WHERE salon_id = ? AND name IN (?)', ['s1', NAMES]);
    check('noms complets conservés, ids ≤ 36 et distincts', rows.length === 2 && rows.every((r) => r.id.length <= 36 && NAMES.includes(r.name)) && rows[0].id !== rows[1].id, rows.map((r) => r.id).join(' | '));
  } finally {
    await clean();
  }
  await pool.end();
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

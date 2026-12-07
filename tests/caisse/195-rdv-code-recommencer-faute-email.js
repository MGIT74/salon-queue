// Code de vérification RDV « pas reçu » :
//  - le client qui RECOMMENCE sa réservation (même email) n'est plus bloqué par le créneau qu'il gardait lui-même ;
//  - faute de frappe dans le domaine de l'email (« gmail.con ») : correction proposée avant l'envoi du code.
// Vraie base + vrai serveur (port 3999) ; les emails partent vers un petit serveur SMTP du test.
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_USER = process.env.DB_USER || 'sq';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'sqpass';
process.env.DB_NAME = process.env.DB_NAME || 'salonq';
process.env.SETTINGS_ENCRYPTION_KEY = process.env.SETTINGS_ENCRYPTION_KEY || 'testkeytestkeytestkeytestkey123456';
const path = require('path'), fs = require('fs'), net = require('net'), crypto = require('crypto');
const { pool } = require(path.join(__dirname, '../../src/db'));
const BASE = 'http://127.0.0.1:3999';
const SMTP_PORT = 2527;
const PUB = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test' };
const ADMIN = Object.assign({ 'X-Admin-Password': 'adminpw' }, PUB);
const call = async (method, p, body, h) => { const r = await fetch(BASE + p, { method, headers: h || PUB, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 240) + ']' : '')); };

// Mini serveur SMTP : garde le texte de chaque email reçu.
const mails = [];
const smtp = net.createServer((sock) => {
  let buf = '', inData = false;
  sock.write('220 test\r\n');
  sock.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while (true) {
      if (inData) {
        i = buf.indexOf('\r\n.\r\n'); if (i < 0) break;
        mails.push(buf.slice(0, i)); buf = buf.slice(i + 5); inData = false; sock.write('250 ok\r\n'); continue;
      }
      i = buf.indexOf('\r\n'); if (i < 0) break;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 test\r\n');
      else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
      else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('250 ok\r\n');
    }
  });
  sock.on('error', () => {});
});
const decode = (raw) => raw.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
const lastCode = () => { const m = decode(mails[mails.length - 1] || '').match(/Subject: =\?UTF-8\?Q\?(\d{3})_(\d{3})|Subject: (\d{3}) (\d{3})/); return m ? (m[1] || m[3]) + (m[2] || m[4]) : null; };
const waitMail = async (n) => { for (let k = 0; k < 40 && mails.length < n; k++) await new Promise((r) => setTimeout(r, 50)); };

const d = new Date(Date.now() + 44 * 864e5);
const DAY = d.toISOString().slice(0, 10);
const EMAIL = 'Karim195@Client.test';
const booking = (time, email) => ({ client_name: 'T195 Karim', email: email || EMAIL, phone: '0612345678', service_id: 'sv1', extras: [], products: [], barber_id: 'b1', date: DAY, time, base_url: 'http://x.test/rdv.html' });

(async () => {
  await new Promise((r) => smtp.listen(SMTP_PORT, '127.0.0.1', r));
  const KEYS = ['smtp_host', 'smtp_port', 'smtp_user', 'smtp_from', 'rdv_guest_email_code', 'rdv_buffer_min'];
  const [old] = await pool.query('SELECT `key`, value FROM settings WHERE salon_id = ? AND `key` IN (?)', ['s1', KEYS]);
  const [oldSched] = await pool.query("SELECT * FROM barber_schedules WHERE barber_id = 'b1'");
  try {
    await pool.query("DELETE FROM booking_verifications WHERE email LIKE '%195@client.test'");
    await pool.query("UPDATE barbers SET accepts_appointments = 1 WHERE id = 'b1'");
    await pool.query("DELETE FROM barber_schedules WHERE barber_id = 'b1'");
    for (let w = 0; w <= 6; w++) await pool.query("INSERT INTO barber_schedules (id, barber_id, weekday, start_time, end_time, active) VALUES (UUID(), 'b1', ?, '09:00:00', '19:00:00', 1)", [w]);
    await pool.query("DELETE FROM settings WHERE salon_id = 's1' AND `key` = 'rdv_guest_email_code'");
    await call('PUT', '/api/settings', { smtp_host: '127.0.0.1', smtp_port: String(SMTP_PORT), smtp_user: '', smtp_from: 'salon@test.test', rdv_buffer_min: '0' }, ADMIN);

    console.log('\n[A] Le client recommence sa réservation (code pas reçu, page rechargée)');
    let r1 = await call('POST', '/api/appointments/verify/start', { kind: 'single', booking: booking('10:00') });
    check('1er code envoyé, 10:00 gardé', r1.status === 200 && r1.data.verification_id, JSON.stringify(r1.data));
    let o = await call('POST', '/api/appointments/verify/start', { kind: 'single', booking: booking('10:00', 'autre195@client.test') });
    check('un AUTRE client : 10:00 refusé (gardé)', o.status >= 400, o.status);
    const r2 = await call('POST', '/api/appointments/verify/start', { kind: 'single', booking: booking('10:00', 'karim195@client.test') });
    check('le MÊME client (même email, autre casse) : 10:00 accepté, nouveau code', r2.status === 200 && r2.data.verification_id && r2.data.verification_id !== r1.data.verification_id, r2.status + ' ' + JSON.stringify(r2.data));
    const [[v1]] = await pool.query('SELECT status FROM booking_verifications WHERE id = ?', [r1.data.verification_id]);
    check('l\'ancienne vérification est abandonnée (replaced)', v1.status === 'replaced', v1.status);
    const c1 = await call('POST', '/api/appointments/verify/confirm', { verification_id: r1.data.verification_id, code: '000000' });
    check('l\'ancien code ne sert plus', c1.status === 410, c1.status);
    o = await call('POST', '/api/appointments/verify/start', { kind: 'single', booking: booking('10:00', 'autre195@client.test') });
    check('10:00 toujours gardé pour lui face aux autres', o.status >= 400, o.status);
  } finally {
    await pool.query("DELETE FROM booking_verifications WHERE email LIKE '%195@client.test'");
    await pool.query("DELETE FROM barber_schedules WHERE barber_id = 'b1'");
    for (const r of oldSched) await pool.query('INSERT INTO barber_schedules SET ?', [r]);
    await pool.query('DELETE FROM settings WHERE salon_id = ? AND `key` IN (?)', ['s1', KEYS]);
    for (const r of old) await pool.query('INSERT INTO settings (salon_id, `key`, value) VALUES (?,?,?)', ['s1', r.key, r.value]);
    smtp.close();
  }

  console.log('\n[B] Faute de frappe dans l\'email');
  const app = fs.readFileSync(path.join(__dirname, '../../public/app.js'), 'utf8');
  const grab = (n) => { const i = app.indexOf('function ' + n + '('); const j = app.indexOf('\nfunction ', i + 10); return app.slice(i, j); };
  const ctx = {};
  // eslint-disable-next-line no-new-func
  new Function('ctx', app.slice(app.indexOf('var COMMON_EMAIL_DOMAINS'), app.indexOf(';\n', app.indexOf('var COMMON_EMAIL_DOMAINS')) + 2) + grab('editDistance') + grab('emailTypoSuggestion') + 'ctx.s = emailTypoSuggestion;')(ctx);
  const cases = [['karim@gmail.con', 'karim@gmail.com'], ['Karim.B@gmial.com', 'Karim.B@gmail.com'], ['a@hotmial.fr', 'a@hotmail.fr'], ['a@hotmail.ft', 'a@hotmail.fr'],
    ['a@outlok.fr', 'a@outlook.fr'], ['a@orange.fe', 'a@orange.fr'], ['a@yahou.fr', 'a@yahoo.fr'], ['a@iclod.com', 'a@icloud.com'], ['a@gmail.co', 'a@gmail.com']];
  cases.forEach(([inp, want]) => check(inp + ' -> ' + want, ctx.s(inp) === want, ctx.s(inp)));
  [['a@gmail.com', ''], ['a@free.fr', ''], ['a@sfr.fr', ''], ['eric@dokatel.com', ''], ['contact@thebarberone.com', ''], ['a@live.fr', ''], ['pas-un-email', '']]
    .forEach(([inp]) => check(inp + ' : rien proposé', ctx.s(inp) === '', ctx.s(inp)));

  const rdv = fs.readFileSync(path.join(__dirname, '../../public/rdv.html'), 'utf8');
  check('RDV seul : proposition avant l\'envoi du code', /if \(cp\) \{ toast\(cp, true\); return; \}\n  if \(!emailTypoGate\('rdv-email', submitAppointment\)\) return;/.test(rdv));
  check('RDV à plusieurs : idem', /if \(email && !emailTypoGate\('grp-email', submitGroup\)\) return;/.test(rdv));
  check('« Oui, corriger » / « Non, garder » (garder : plus redemandé)', /Oui, corriger/.test(rdv) && /emailTypoKept\[email\.toLowerCase\(\)\] = true/.test(rdv));

  await pool.end();
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

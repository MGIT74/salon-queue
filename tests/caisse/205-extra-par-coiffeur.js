// RDV extra réglé par coiffeur et par jour (Coiffeurs > Horaires > « + Extra ») : sa propre plage « dès … jusqu'à … »
// ou « Pas d'extra ce jour-là ». Sans réglage : la plage générale du salon (Réglages > Calendrier). Vrai serveur (3999).
const { execSync } = require('child_process');
const fs = require('fs'), path = require('path');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb --default-character-set=utf8mb4 -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const H1 = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const HA = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpw' };
const api = async (method, p, body, headers = H1) => { const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 240) + ']' : '')); };

(async () => {
  const D = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), WD = new Date(D + 'T00:00:00Z').getUTCDay();
  const D2 = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10), WD2 = new Date(D2 + 'T00:00:00Z').getUTCDay();
  const savedSch = sql("SELECT CONCAT_WS('|',weekday,start_time,end_time,active) FROM barber_schedules WHERE barber_id='b1'").split('\n').filter(Boolean);
  const savedBrk = sql("SELECT CONCAT_WS('|',weekday,start_time,end_time) FROM barber_breaks WHERE barber_id='b1'").split('\n').filter(Boolean);
  const savedSet = sql("SELECT CONCAT_WS('|',settings.key,value) FROM settings WHERE salon_id='s1' AND settings.key IN ('extra_from_hour','extra_to_hour')").split('\n').filter(Boolean);
  const savedSalon = sql("SELECT COUNT(*) FROM salon_schedules WHERE salon_id='s1'");
  const base = [0, 1, 2, 3, 4, 5, 6].map((w) => ({ weekday: w, active: true, start_time: '09:30', end_time: '19:00' }));
  const put = (sch) => api('PUT', '/api/barbers/b1/schedule', { schedules: sch, breaks: [{ weekday: WD, start_time: '13:00', end_time: '14:00' }, { weekday: WD2, start_time: '13:00', end_time: '14:00' }] }, HA);
  const fc = (date, time) => api('GET', `/api/appointments/force-check?barber_id=b1&date=${date}&time=${time}&service_id=sv1`);
  try {
    await api('PUT', '/api/settings', { extra_from_hour: '08:30', extra_to_hour: '20:00' }, HA);
    console.log('\n[A] Enregistrement des horaires');
    let r = await put(base.map((x) => x.weekday === WD ? Object.assign({}, x, { extra_from: '07:00', extra_to: '21:00' }) : x.weekday === WD2 ? Object.assign({}, x, { extra_off: true }) : x));
    check('horaires + extra du jour enregistrés', r.status === 200, JSON.stringify(r.body));
    const row = sql(`SELECT CONCAT_WS('|',extra_from,extra_to,extra_off) FROM barber_schedules WHERE barber_id='b1' AND weekday=${WD}`);
    check('jour A : plage 07:00 – 21:00 en base', row === '07:00:00|21:00:00|0', row);
    check('jour B : « pas d\'extra » en base', sql(`SELECT extra_off FROM barber_schedules WHERE barber_id='b1' AND weekday=${WD2}`) === '1');
    r = await api('GET', '/api/barbers');
    const b1 = r.body.items.find((x) => x.id === 'b1'), s = b1.schedules.find((x) => x.weekday === WD);
    check('liste des coiffeurs : la plage arrive aux écrans (agenda)', String(s.extra_from).startsWith('07:00') && String(s.extra_to).startsWith('21:00'), JSON.stringify(s));
    r = await put(base.map((x) => x.weekday === WD ? Object.assign({}, x, { extra_from: '20:00', extra_to: '08:00' }) : x));
    check('plage à l\'envers : refusée', r.status === 400);
    r = await put(base.map((x) => x.weekday === WD ? Object.assign({}, x, { extra_from: '05:00', extra_to: '08:00' }) : x));
    check('avant 6:00 : refusé', r.status === 400);
    r = await put(base.map((x) => x.weekday === WD ? Object.assign({}, x, { extra_from: '07:00', extra_to: '09:00', extra_off: true }) : x));
    check('plage + « pas d\'extra » à la fois : refusé', r.status === 400);
    r = await api('PUT', '/api/barbers/b1/schedule', { schedules: base }, H1);
    check('un coiffeur ne peut pas changer ses horaires lui-même', r.status === 401 || r.status === 403, r.status);
    await put(base.map((x) => x.weekday === WD ? Object.assign({}, x, { extra_from: '07:00', extra_to: '21:00' }) : x.weekday === WD2 ? Object.assign({}, x, { extra_off: true }) : x));

    console.log('\n[B] Le réglage du coiffeur passe avant celui du salon (8:30 – 20:00)');
    r = await fc(D, '07:15');
    check('jour A, 7:15 : extra accepté (plage du coiffeur dès 7:00)', r.body.ok && r.body.extra && r.body.extra.kind === 'before', JSON.stringify(r.body));
    r = await fc(D, '06:45');
    check('jour A, 6:45 : refusé avec la plage du coiffeur', r.body.ok === false && /pour ce coiffeur ce jour-là \(7:00 – 21:00\)/.test(r.body.error), JSON.stringify(r.body));
    r = await fc(D, '20:15');
    check('jour A, 20:15 : accepté (après la plage du salon, dans celle du coiffeur)', r.body.ok && r.body.extra && r.body.extra.kind === 'after', JSON.stringify(r.body));
    r = await fc(D2, '19:15');
    check('jour B (« pas d\'extra ») : après la fermeture refusé', r.body.ok === false && /Pas de RDV extra ce jour-là/.test(r.body.error), JSON.stringify(r.body));
    r = await fc(D2, '13:10');
    check('jour B : pendant la pause refusé aussi', r.body.ok === false && /Pas de RDV extra/.test(r.body.error), JSON.stringify(r.body));
    r = await fc(D2, '10:00');
    check('jour B : un RDV normal dans les horaires reste possible', r.body.ok && !r.body.extra, JSON.stringify(r.body));
    await put(base);
    r = await fc(D, '07:15');
    check('sans réglage du coiffeur : la plage du salon s\'applique (7:15 refusé)', r.body.ok === false && /par le salon \(8:30 – 20:00\)/.test(r.body.error), JSON.stringify(r.body));
    r = await fc(D, '08:45');
    check('sans réglage : 8:45 accepté (plage du salon)', r.body.ok && r.body.extra, JSON.stringify(r.body));

    console.log('\n[C] Écrans');
    const src = (f) => fs.readFileSync(path.join(__dirname, '../../public', f), 'utf8');
    ['caisse.html', 'poste.html', 'dashboard.html'].forEach((f) => {
      const t = src(f);
      check(f + ' : agenda suit la plage du coiffeur (xw) et « pas d\'extra » cache les zones', /xw: s\.extra_off \? 'off'/.test(t) && /if \(bd\.xw === 'off'\) return '';/.test(t) && /bd\.xw !== 'off' && pdCanExtra/.test(t));
    });
    const d = src('dashboard.html');
    check('Coiffeurs > Horaires : bouton « + Extra » et ligne « Extra dès … jusqu\'à … »', /addExtraRow\(this\)/.test(d) && /function extraRowHtml/.test(d) && /Pas d\\'extra ce jour-là/.test(d) && /out\.extra_off = true/.test(d));
  } finally {
    sql("DELETE FROM barber_schedules WHERE barber_id='b1'; DELETE FROM barber_breaks WHERE barber_id='b1'; DELETE FROM settings WHERE salon_id='s1' AND settings.key IN ('extra_from_hour','extra_to_hour')");
    savedSch.forEach((l) => { const [w, a, b, c] = l.split('|'); sql(`INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${w},'${a}','${b}',${c})`); });
    savedBrk.forEach((l) => { const [w, a, b] = l.split('|'); sql(`INSERT INTO barber_breaks (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${w},'${a}','${b}',1)`); });
    savedSet.forEach((l) => { const [k, v] = l.split('|'); sql(`INSERT INTO settings (salon_id, settings.key, value) VALUES ('s1','${k}','${v}')`); });
  }
  console.log('\n' + pass + ' OK, ' + fail + ' échec(s)' + (savedSalon !== '0' ? ' (salon_schedules présents)' : ''));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

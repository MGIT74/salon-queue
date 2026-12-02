// Règle du salon : le chrono ne RETIRE jamais un créneau libre (agenda ET en ligne) - le retard sur un RDV, c'est le
// coiffeur qui le gère. Il sert seulement à en AJOUTER (RDV terminé en avance : test 164).
// Les clients SANS RDV (borne) gardent le coiffeur occupé pendant la durée PRÉVUE de leur prestation, sans dépassement.
// Vidéo client : Emin, Valentin (16:55-17:20) pas encore terminé à 17:15, trou « Libre · 25 min » jusqu'à 17:45 ->
// « Aucun créneau disponible ». Vraie base + vrai serveur (port 3999), aujourd'hui.
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_USER = process.env.DB_USER || 'sq';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'sqpass';
process.env.DB_NAME = process.env.DB_NAME || 'salonq';
process.env.SETTINGS_ENCRYPTION_KEY = process.env.SETTINGS_ENCRYPTION_KEY || 'testkeytestkeytestkeytestkey123456';
const path = require('path');
const { pool } = require(path.join(__dirname, '../../src/db'));
const BASE = 'http://127.0.0.1:3999';
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 200) + ']' : '')); };
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
function paris() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  return { day: g('year') + '-' + g('month') + '-' + g('day'), min: Number(g('hour')) * 60 + Number(g('minute')) };
}
const KEYS = ['rdv_buffer_min', 'rdv_min_lead_min', 'rdv_slot_step_min'];

(async () => {
  const { day: DAY, min: N } = paris();
  if (N < 60 || N > 1439 - 100) { console.log('  (heure trop proche de minuit pour ce test : ignoré)\n\n0 OK, 0 ECHEC'); await pool.end(); return; }
  const slots = async (staff) => ((await (await fetch(BASE + '/api/appointments/availability?all=1&date=' + DAY + '&service_id=sv1&barber_id=b1',
    { headers: Object.assign({ 'X-Salon-Slug': 'test' }, staff ? { 'X-Admin-Password': 'adminpw' } : {}) })).json()).slots || []).map((x) => x.time);
  const [[b1]] = await pool.query("SELECT accepts_appointments, timer_enabled FROM barbers WHERE id = 'b1'");
  const [oldSet] = await pool.query('SELECT `key`, value FROM settings WHERE salon_id = ? AND `key` IN (?)', ['s1', KEYS]);
  const [oldSched] = await pool.query("SELECT * FROM barber_schedules WHERE barber_id = 'b1'");
  const [oldBreaks] = await pool.query("SELECT id FROM barber_breaks WHERE barber_id = 'b1' AND active = 1");
  const clean = async () => {
    await pool.query("DELETE FROM appointments WHERE id LIKE 't192-%'");
    await pool.query("DELETE FROM queue WHERE id LIKE 't192-%'");
  };
  try {
    for (const [k, v] of [['rdv_buffer_min', '0'], ['rdv_min_lead_min', '0'], ['rdv_slot_step_min', '15']]) {
      await pool.query('INSERT INTO settings (salon_id, `key`, value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE value = VALUES(value)', ['s1', k, v]);
    }
    await pool.query("UPDATE barbers SET accepts_appointments = 1, timer_enabled = 1 WHERE id = 'b1'");
    await pool.query("UPDATE barber_breaks SET active = 0 WHERE barber_id = 'b1'");
    await pool.query("DELETE FROM barber_schedules WHERE barber_id = 'b1'");
    for (let w = 0; w <= 6; w++) await pool.query("INSERT INTO barber_schedules (id, barber_id, weekday, start_time, end_time, active) VALUES (UUID(), 'b1', ?, '00:00:00', '23:59:00', 1)", [w]);
    await pool.query("DELETE FROM queue WHERE barber_id = 'b1' AND status IN ('waiting','in_progress')");
    await clean();

    // [A] RDV en retard (comme Valentin) : début il y a 20 min (30 min) -> fin prévue dans 10 min, PAS encore lancé.
    // Trou de 30 min ensuite, puis un autre RDV. Le trou doit rester réservable.
    const s1 = N - 20, gap = s1 + 30, next = gap + 30;
    await pool.query("INSERT INTO queue (id, salon_id, client_name, service_id, barber_id, status, checkin_at, total_duration_min) VALUES ('t192-q1','s1','T192 retard','sv1','b1','waiting', UTC_TIMESTAMP() - INTERVAL 20 MINUTE, 30)");
    await pool.query("INSERT INTO appointments (id, salon_id, barber_id, client_name, service_id, scheduled_at, status, cancel_token, promoted_queue_id) VALUES ('t192-a1','s1','b1','T192 retard','sv1',?,'confirmed','tok192a','t192-q1')", [DAY + ' ' + hm(s1) + ':00']);
    await pool.query("INSERT INTO appointments (id, salon_id, barber_id, client_name, service_id, scheduled_at, status, cancel_token) VALUES ('t192-a2','s1','b1','T192 suivant','sv1',?,'confirmed','tok192b')", [DAY + ' ' + hm(next) + ':00']);
    console.log('\n[A] RDV pas encore lancé alors que son heure est passée (maintenant ' + hm(N) + ', trou ' + hm(gap) + '-' + hm(next) + ')');
    let st = await slots(true), pub = await slots(false);
    check('agenda (équipe) : le trou ' + hm(gap) + ' reste proposé', st.includes(hm(gap)), st.filter((t) => t >= hm(N) && t <= hm(next + 15)).join(','));
    check('en ligne (client) : le trou ' + hm(gap) + ' reste proposé', pub.includes(hm(gap)), pub.filter((t) => t >= hm(N) && t <= hm(next + 15)).join(','));
    check('rien dans le passé', !st.some((t) => t <= hm(N)));

    // [B] Même RDV lancé mais qui dépasse (commencé il y a 40 min pour 30 min) : ne bloque pas non plus.
    await pool.query("UPDATE queue SET status = 'in_progress', start_at = UTC_TIMESTAMP() - INTERVAL 40 MINUTE WHERE id = 't192-q1'");
    console.log('\n[B] RDV en cours qui dépasse son temps');
    st = await slots(true); pub = await slots(false);
    check('agenda + en ligne : le trou reste proposé', st.includes(hm(gap)) && pub.includes(hm(gap)), pub.filter((t) => t >= hm(N) && t <= hm(next + 15)).join(','));

    // [C] Client SANS RDV (borne) en cours depuis 5 min pour 30 min : le coiffeur est occupé ~25 min -> trou caché.
    await clean();
    await pool.query("INSERT INTO appointments (id, salon_id, barber_id, client_name, service_id, scheduled_at, status, cancel_token) VALUES ('t192-a2','s1','b1','T192 suivant','sv1',?,'confirmed','tok192b')", [DAY + ' ' + hm(N + 60) + ':00']);
    await pool.query("INSERT INTO queue (id, salon_id, client_name, service_id, barber_id, status, checkin_at, start_at, total_duration_min) VALUES ('t192-q2','s1','T192 borne','sv1','b1','in_progress', UTC_TIMESTAMP() - INTERVAL 10 MINUTE, UTC_TIMESTAMP() - INTERVAL 5 MINUTE, 30)");
    console.log('\n[C] Client sans RDV (borne) en cours : occupe le coiffeur pour la durée prévue');
    st = await slots(true);
    const firstAfter = st.find((t) => t > hm(N));
    check('pas de créneau avant la fin prévue de sa coupe (~' + hm(N + 25) + ')', firstAfter && firstAfter >= hm(N + 24), firstAfter);
    // [D] Client sans RDV qui DÉPASSE (commencé il y a 40 min pour 30) : son dépassement ne bloque pas.
    await pool.query("UPDATE queue SET start_at = UTC_TIMESTAMP() - INTERVAL 40 MINUTE WHERE id = 't192-q2'");
    st = await slots(true);
    const f2 = st.find((t) => t > hm(N));
    console.log('\n[D] Client sans RDV qui dépasse son temps');
    check('son dépassement ne retire aucun créneau (1er créneau dans les 15 min)', f2 && f2 <= hm(N + 15), f2);
  } finally {
    await clean();
    await pool.query("DELETE FROM barber_schedules WHERE barber_id = 'b1'");
    for (const r of oldSched) await pool.query('INSERT INTO barber_schedules SET ?', [r]);
    if (oldBreaks.length) await pool.query('UPDATE barber_breaks SET active = 1 WHERE id IN (?)', [oldBreaks.map((r) => r.id)]);
    await pool.query("UPDATE barbers SET accepts_appointments = ?, timer_enabled = ? WHERE id = 'b1'", [b1.accepts_appointments, b1.timer_enabled]);
    await pool.query('DELETE FROM settings WHERE salon_id = ? AND `key` IN (?)', ['s1', KEYS]);
    for (const r of oldSet) await pool.query('INSERT INTO settings (salon_id, `key`, value) VALUES (?,?,?)', ['s1', r.key, r.value]);
  }
  await pool.end();
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

// RDV « extra » : l'équipe (admin, Mon poste, caisse / page Agenda) peut ajouter un RDV en dehors des horaires du
// coiffeur - avant l'ouverture, pendant la pause, après la fermeture - de 6:00 à minuit, un jour où il travaille.
// Jamais proposé en ligne. Étiquette violette « Extra » dans l'agenda, trace de qui l'a ajouté, caisse ouverte pour
// l'encaisser. Vrai serveur (port 3999) + vraie page Mon poste dans Chromium.
const { execSync } = require('child_process');
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync(`mariadb --default-character-set=utf8mb4 -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const H1 = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const HA = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpw' };
const api = async (method, p, body, headers = H1) => { const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + String(x).slice(0, 240) + ']' : '')); };
let playwright = null;
try { playwright = require('playwright'); } catch (e) {}

(async () => {
  const D = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  const WD = new Date(D + 'T00:00:00Z').getUTCDay();
  const OFF = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);   // jour de repos de b1
  // Horaires / pauses de b1 et b2 avant le test : remis à la fin (d'autres tests en dépendent).
  const savedSch = sql("SELECT CONCAT_WS('|',barber_id,weekday,start_time,end_time,active) FROM barber_schedules WHERE barber_id IN ('b1','b2')").split('\n').filter(Boolean);
  const savedBrk = sql("SELECT CONCAT_WS('|',barber_id,weekday,start_time,end_time,active) FROM barber_breaks WHERE barber_id='b1'").split('\n').filter(Boolean);
  const restoreSchedules = () => {
    sql("DELETE FROM barber_schedules WHERE barber_id IN ('b1','b2'); DELETE FROM barber_breaks WHERE barber_id='b1';");
    savedSch.forEach((l) => { const [b, w, s0, e0, a] = l.split('|'); sql(`INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'${b}',${w},'${s0}','${e0}',${a})`); });
    savedBrk.forEach((l) => { const [b, w, s0, e0, a] = l.split('|'); sql(`INSERT INTO barber_breaks (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'${b}',${w},'${s0}','${e0}',${a})`); });
  };
  const clean = () => sql("DELETE FROM appointments WHERE client_name LIKE 'T203 %'; DELETE FROM barber_schedules WHERE barber_id IN ('b1','b2'); DELETE FROM barber_breaks WHERE barber_id='b1';");
  clean();
  sql(`INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${WD},'09:30:00','19:00:00',1),(UUID(),'b2',${WD},'09:30:00','19:00:00',1);
       INSERT INTO barber_breaks (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${WD},'13:00:00','14:00:00',1)`);
  const dur = Number(sql("SELECT duration_min FROM services WHERE id='sv1'"));
  const fc = (time, barber = 'b1', h = H1) => api('GET', `/api/appointments/force-check?barber_id=${barber}&date=${D}&time=${time}&service_id=sv1`, null, h);
  const create = (time, name, extra = true, barber = 'b1', h = H1, date = D) => api('POST', '/api/appointments/admin-create', { barber_id: barber, client_name: 'T203 ' + name, service_id: 'sv1', date, time, force: extra, force_ack: extra }, h);

  console.log('\n[A] Vérification (aperçu)');
  let r = await fc('08:45');
  check('8:45 (avant 9:30) : RDV extra « avant l\'ouverture »', r.body.ok && r.body.extra && r.body.extra.kind === 'before' && /9:30/.test(r.body.extra.label), JSON.stringify(r.body));
  r = await fc('13:10');
  check('13:10 (pause) : RDV extra « pendant la pause », la pause n\'est pas un chevauchement', r.body.ok && r.body.extra.kind === 'pause' && !(r.body.overlaps || []).length, JSON.stringify(r.body));
  r = await fc('19:15');
  check('19:15 (après 19:00) : RDV extra « après la fermeture »', r.body.ok && r.body.extra.kind === 'after', JSON.stringify(r.body));
  r = await fc('05:30');
  check('5:30 : refusé (de 6:00 à minuit)', r.body.ok === false && /6:00/.test(r.body.error), JSON.stringify(r.body));
  r = await fc('23:50');
  check('23:50 + prestation qui dépasse minuit : refusé', dur > 10 ? r.body.ok === false : true, JSON.stringify(r.body));
  r = await api('GET', `/api/appointments/force-check?barber_id=b1&date=${OFF}&time=10:00&service_id=sv1`);
  check('jour de repos du coiffeur : refusé', r.body.ok === false, JSON.stringify(r.body));
  r = await fc('08:45', 'b2', H1);
  check('sans désigner le collègue (en-tête) : refusé', r.body.ok === false && /lui-même/.test(r.body.error), JSON.stringify(r.body));
  r = await fc('08:45', 'b2', Object.assign({}, H1, { 'X-Acting-As-Barber-Id': 'b2' }));
  check('pour un collègue désigné (bulle / « pour un collègue ») : accepté', r.body.ok && r.body.extra, JSON.stringify(r.body));
  r = await fc('08:45', 'b2', HA);
  check('l\'admin peut pour tout le monde', r.body.ok && r.body.extra, JSON.stringify(r.body));
  r = await fc('10:00');
  check('dans les horaires et libre : pas « extra »', r.body.ok && !r.body.extra, JSON.stringify(r.body));

  console.log('\n[A2] Plage des RDV extra réglée par le salon (Réglages > Calendrier), pas une heure fixe');
  const savedSalon = sql("SELECT CONCAT_WS('|',weekday,start_time,end_time,active) FROM salon_schedules WHERE salon_id='s1'").split('\n').filter(Boolean);
  const restoreSalon = () => {
    sql("DELETE FROM salon_schedules WHERE salon_id='s1'; DELETE FROM settings WHERE salon_id='s1' AND settings.key IN ('extra_from_hour','extra_to_hour')");
    savedSalon.forEach((l) => { const [w, a0, b0, ac] = l.split('|'); sql(`INSERT INTO salon_schedules (id,salon_id,weekday,start_time,end_time,active) VALUES (UUID(),'s1',${w},'${a0}','${b0}',${ac})`); });
  };
  r = await api('PUT', '/api/settings', { extra_from_hour: '07:00', extra_to_hour: '22:00' }, HA);
  check('réglage « RDV extra de 7:00 à 22:00 » enregistré', r.status === 200, JSON.stringify(r.body));
  r = await api('GET', '/api/salon-calendar/schedule');
  check('agenda : la plage des extras est envoyée aux écrans', r.body.extra_window && r.body.extra_window.from === '07:00' && r.body.extra_window.to === '22:00', JSON.stringify(r.body.extra_window));
  r = await api('PUT', '/api/settings', { extra_from_hour: '20:00', extra_to_hour: '08:00' }, HA);
  check('plage à l\'envers : refusée', r.status === 400);
  r = await fc('07:00');
  check('coiffeur 9:30 – 19:00, plage 7:00 – 22:00 : extra à 7:00 accepté', r.body.ok && r.body.extra && r.body.extra.kind === 'before', JSON.stringify(r.body));
  r = await fc('06:45');
  check('6:45 (avant la plage) : refusé', r.body.ok === false && /plage réglée par le salon \(7:00 – 22:00\)/.test(r.body.error), JSON.stringify(r.body));
  r = await fc('21:30');
  check('21:30 : accepté si la prestation finit avant 22:00', dur <= 30 ? r.body.ok && r.body.extra && r.body.extra.kind === 'after' : r.body.ok === false, JSON.stringify(r.body));
  r = await fc('21:55');
  check('21:55 : dépasse la plage -> refusé', r.body.ok === false && /plage réglée/.test(r.body.error), JSON.stringify(r.body));
  // Salon fermé ce jour-là (horaires généraux du salon : les autres jours seulement).
  sql("DELETE FROM salon_schedules WHERE salon_id='s1'");
  for (let w = 0; w <= 6; w++) if (w !== WD) sql(`INSERT INTO salon_schedules (id,salon_id,weekday,start_time,end_time,active) VALUES (UUID(),'s1',${w},'09:00:00','19:00:00',1)`);
  r = await fc('08:00');
  check('salon fermé ce jour-là (horaires généraux) : pas d\'extra', r.body.ok === false && /fermé/.test(r.body.error), JSON.stringify(r.body));
  sql(`INSERT INTO salon_schedules (id,salon_id,weekday,start_time,end_time,active) VALUES (UUID(),'s1',${WD},'09:30:00','19:00:00',1)`);
  r = await fc('07:00');
  check('horaires du salon = horaires du coiffeur (9:30 – 19:00) : l\'extra à 7:00 reste possible (plage du réglage)', r.body.ok && r.body.extra, JSON.stringify(r.body));
  const salonCleanup = restoreSalon;

  console.log('\n[B] Création');
  r = await create('08:45', 'Ryan', false);
  check('sans confirmation : refusé (hors horaires)', r.status === 409, JSON.stringify(r.body));
  r = await create('08:45', 'Ryan');
  check('avec confirmation : RDV extra créé', r.status === 200 && r.body.extra === true && r.body.forced === false, JSON.stringify(r.body));
  check('trace : ajouté par Alice, pas « forcé »', sql("SELECT CONCAT(IFNULL(extra_by,'-'),'|',IFNULL(forced_by,'-'),'|',extra_at IS NOT NULL) FROM appointments WHERE client_name='T203 Ryan'") === 'Alice|-|1');
  r = await create('13:10', 'Lenzo');
  check('pendant la pause : créé', r.status === 200 && r.body.extra, JSON.stringify(r.body));
  r = await create('19:15', 'Mehdi', true, 'b2', HA);
  check('admin, après la fermeture, pour Bob : créé « par l\'admin »', r.status === 200 && sql("SELECT extra_by FROM appointments WHERE client_name='T203 Mehdi'") === "l'admin", JSON.stringify(r.body));
  r = await create('08:50', 'Chevauche');
  check('extra qui chevauche un autre extra : accepté seulement en « forcé » aussi', r.status === 200 && r.body.forced === true && r.body.extra === true, JSON.stringify(r.body));
  r = await create('09:00', 'Collegue', true, 'b2');
  check('coiffeur sans se désigner pour un collègue : le RDV reste le sien', r.status !== 200 || r.body.barber_id === 'b1', JSON.stringify(r.body));
  r = await api('GET', `/api/appointments/availability?date=${D}&service_id=sv1&barber_id=b1`, null, { 'X-Salon-Slug': 'test' });
  const pub = (r.body.slots || []).map((x) => x.time || x);
  check('en ligne : aucun créneau avant 9:30, dans la pause ou après 19:00', pub.length > 0 && pub.every((t) => t >= '09:30' && !(t >= '13:00' && t < '14:00')) && pub.every((t) => t < '19:00'), pub.slice(0, 5).join(',') + '…' + pub.slice(-3).join(','));
  r = await api('GET', `/api/appointments?from=${D}&to=${D}`, null, HA);
  const list = (r.body.items || r.body.appointments || r.body || []);
  const ryan = Array.isArray(list) ? list.find((a) => a.client_name === 'T203 Ryan') : null;
  check('liste des RDV : extra_by / extra_at renvoyés', ryan && ryan.extra_by === 'Alice' && ryan.extra_at, JSON.stringify(ryan || r.body).slice(0, 200));

  console.log('\n[C] Caisse ouverte pour encaisser un extra');
  const prevOpen = sql("SELECT IFNULL((SELECT value FROM settings WHERE salon_id='s1' AND settings.key='caisse_open_enabled'),'NULL')");
  const prevHour = sql("SELECT IFNULL((SELECT value FROM settings WHERE salon_id='s1' AND settings.key='caisse_open_hour'),'NULL')");
  sql("DELETE FROM cash_closings WHERE salon_id='s1'");
  // Ouverture automatique dans 2 h : la caisse est « avant l'ouverture ».
  const nowHm = execSync("TZ=Europe/Paris date +%H:%M").toString().trim();
  const later = nowHm < '21:30' ? execSync("TZ=Europe/Paris date -d '+2 hours' +%H:%M").toString().trim() : '23:59';
  const nowP = execSync("TZ=Europe/Paris date +'%Y-%m-%d %H:%M:00'").toString().trim();
  await api('PUT', '/api/settings', { caisse_open_enabled: '1', caisse_open_hour: later, caisse_close_enabled: '0' }, HA);
  r = await api('GET', '/api/settings/public', null, { 'X-Salon-Slug': 'test' });
  const lockedBefore = !!r.body.caisse_locked_until;
  sql(`INSERT INTO appointments (id,salon_id,barber_id,client_name,service_id,scheduled_at,status,cancel_token,extra_by,extra_at) VALUES ('t203-now','s1','b1','T203 Maintenant','sv1','${nowP}','confirmed','t203now','Alice',UTC_TIMESTAMP())`);
  r = await api('GET', '/api/settings/public', null, { 'X-Salon-Slug': 'test' });
  const lockedAfter = !!r.body.caisse_locked_until;
  check('avant l\'ouverture : caisse fermée, mais ouverte quand un RDV extra est à cette heure', lockedBefore && !lockedAfter, JSON.stringify({ lockedBefore, lockedAfter }));
  sql("DELETE FROM appointments WHERE id='t203-now'");
  const restore = (k, v) => sql(v === 'NULL' ? `DELETE FROM settings WHERE salon_id='s1' AND settings.key='${k}'` : `UPDATE settings SET value='${v}' WHERE salon_id='s1' AND settings.key='${k}'`);
  restore('caisse_open_enabled', prevOpen); restore('caisse_open_hour', prevHour);
  sql("DELETE FROM settings WHERE salon_id='s1' AND settings.key='caisse_close_enabled'");

  if (playwright) {
    console.log('\n[D] Agenda de Mon poste');
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
    const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    const p = await b.newPage({ viewport: { width: 1280, height: 1000 } });
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(BASE + '/poste.html?salon=test'); await p.waitForTimeout(1200);
    for (const d of '1111') await p.click('#keypad [data-k="' + d + '"]').catch(() => {});
    await p.waitForTimeout(2500);
    await p.evaluate(() => gotoAgenda()); await p.waitForTimeout(1200);
    await p.evaluate((d) => pdShowDay(d), D); await p.waitForTimeout(2000);
    const info = await p.evaluate(() => {
      const ex = [...document.querySelectorAll('.pd-block.extra')].map((x) => x.textContent);
      const zones = [...document.querySelectorAll('.pd-col.me .pd-extra-btn')].map((x) => x.textContent);
      const other = document.querySelectorAll('.pd-col:not(.me) .pd-extra-btn').length;
      const hours = [...document.querySelectorAll('.pd-hour, .pd-hours span, .pd-h')].map((x) => x.textContent.trim()).filter(Boolean);
      return { ex, zones, other, hours: hours.slice(0, 3) };
    });
    check('blocs violets « Extra » dans l\'agenda (étiquette quand il y a la place)', info.ex.length >= 5 && info.ex.filter((t) => /Extra/.test(t)).length >= 2, JSON.stringify(info.ex));
    check('ma colonne : « + Extra avant 9:30 », « pendant la pause », « après 19:00 »', info.zones.some((t) => /avant 9:30/.test(t)) && info.zones.some((t) => /pause/.test(t)) && info.zones.some((t) => /après 19:00/.test(t)), JSON.stringify(info.zones));
    check('colonne d\'un collègue : bouton « + Extra » aussi (l\'équipe peut en ajouter pour un collègue)', info.other > 0, info.other);
    // Ajout par la zone « + Extra après 19:00 » : panneau « RDV extra » ouvert d'office
    await p.click('.pd-col.me .pd-extra-btn >> text=après');
    await p.waitForTimeout(800);
    await p.evaluate(() => { paStartSolo(); const el = document.querySelector('#pa-service-grid [data-id="sv1"]'); paSelectService(el); paExtrasNext(); });
    await p.waitForTimeout(2500);
    const panel = await p.evaluate(() => { const w = document.querySelector('#pa-force'); return w ? { cls: w.className, txt: w.textContent, vis: w.style.display } : null; });
    check('« + Extra » : panneau violet « RDV extra · après la fermeture » ouvert', panel && /force-wrap-extra/.test(panel.cls) && /RDV extra · après la fermeture/.test(panel.txt) && /Je confirme ce RDV en dehors des horaires/.test(panel.txt), JSON.stringify(panel).slice(0, 300));
    await p.screenshot({ path: '/tmp/claude-0/h/cr/extra-modal.png' });
    await p.evaluate(() => { const o = document.querySelector('.modal-overlay'); if (o) o.remove(); });
    // Tiroir
    const drawer = await p.evaluate(() => extraInfoHtml({ extra_by: 'Alice', extra_at: new Date().toISOString() }));
    check('tiroir : « RDV extra ajouté par Alice »', /RDV extra ajouté par Alice/.test(drawer));
    await p.evaluate(() => { const el = document.querySelector('.pd-block.extra'); if (el) el.scrollIntoView({ block: 'center' }); });
    await p.screenshot({ path: '/tmp/claude-0/h/cr/extra-agenda.png' });
    check('aucune erreur JavaScript', errs.length === 0, errs.join(' | '));
    await b.close();
  }

  // Vue Jour (caisse / page Agenda, Mon poste, dashboard) : 30 min de plus avant ET après les horaires, même sans
  // RDV ce soir-là (avant : la grille s'arrêtait pile à la fermeture, pas de zone « + Extra après »), et étiquette
  // « Extra » aussi sur un bloc étroit et dans la vue Semaine.
  const fs = require('fs'), path = require('path');
  ['caisse', 'poste', 'dashboard'].forEach((f) => {
    const src = fs.readFileSync(path.join(__dirname, '../../public/' + f + '.html'), 'utf8');
    check(f + ' : vue Jour élargie de 30 min avant / après les horaires', src.includes("hi = hi.map(function (m) { return Math.min(xw ? Math.max(m, xw[1]) : 24 * 60, m + PD_EXTRA_MARGIN); });") && src.includes('if (xw) { lo.push(xw[0]); hi.push(xw[1]); }'));
    check(f + ' : étiquette « Extra » même en bloc étroit, et en vue Semaine', src.includes("(a.extra_by ? '<span class=\"pd-extra-tag\"") && src.includes("(a.extra_by ? ' extra' : '') + '\" data-id=\"' + esc(a.id) + '\" ' +") && src.includes("if (a.extra_by) color = '#8e5cf7';"));
  });
  clean(); restoreSchedules(); salonCleanup();
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

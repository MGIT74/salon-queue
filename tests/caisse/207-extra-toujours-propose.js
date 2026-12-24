// RDV extra toujours proposé dans « Ajouter un RDV » : heures libres hors horaires sous les créneaux (dashboard, caisse, Mon poste),
// peu importe comment la fenêtre a été ouverte ; message clair quand l'heure touchée est impossible. Vrai serveur (3999).
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
const HA = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpw' };
const H1 = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' };
const api = async (m, p, b, h) => { const r = await fetch(BASE + p, { method: m, headers: h || HA, body: b ? JSON.stringify(b) : undefined }); let j = {}; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(x).slice(0, 300) + ']')); };
(async () => {
  const D = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), WD = new Date(D + 'T00:00:00Z').getUTCDay();
  sql(`DROP TABLE IF EXISTS t207_s; CREATE TABLE t207_s AS SELECT * FROM barber_schedules WHERE barber_id='b1'; DROP TABLE IF EXISTS t207_b; CREATE TABLE t207_b AS SELECT * FROM barber_breaks WHERE barber_id='b1';
    DELETE FROM barber_schedules WHERE barber_id='b1' AND weekday=${WD}; DELETE FROM barber_breaks WHERE barber_id='b1' AND weekday=${WD};
    INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active,extra_from,extra_to,extra_off) VALUES (UUID(),'b1',${WD},'09:30','19:00',1,'08:00','20:00',0);
    INSERT INTO barber_breaks (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${WD},'13:00','14:00',1);`);
  const hm = (m) => String(m / 60 | 0).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  let ins = ''; for (let m = 570; m < 1140; m += 30) if (m < 780 || m >= 840) ins += `INSERT INTO appointments (id,salon_id,barber_id,service_id,client_name,scheduled_at,status,created_at,source) VALUES ('t207-${m}','s1','b1','sv1','Client ${hm(m)}','${D} ${hm(m)}:00','confirmed',NOW(),'admin');`;
  sql(ins);
  const xs = (h) => api('GET', `/api/appointments/extra-slots?barber_id=b1&date=${D}&service_id=sv1`, null, h);
  const times = (r, k) => (r.body.slots || []).filter((x) => x.kind === k).map((x) => x.time).join(' ');
  try {
    console.log('\n[A] Heures proposées');
    let r = await xs();
    check('journée pleine : aucun créneau normal, extras proposés', r.body.has_normal === false && r.body.slots.length > 0, JSON.stringify(r.body));
    check('après 19:00 : 19:00 à 19:30 (fin à 20:00 au plus tard)', times(r, 'after') === '19:00 19:15 19:30', times(r, 'after'));
    check('avant 9:30 : 8:00 à 9:00', times(r, 'before') === '08:00 08:15 08:30 08:45 09:00', times(r, 'before'));
    check('pause 13:00 – 14:00 : sans déborder sur le RDV de 14:00', times(r, 'pause') === '13:00 13:15 13:30', times(r, 'pause'));
    const labels = [...new Set(r.body.slots.map((x) => x.label))].join(' | ');
    check('titres avec les vraies heures du coiffeur', labels === 'Avant 9:30 | Pause 13:00 – 14:00 | Après 19:00', labels);
    check('coiffeur pour lui-même : mêmes heures', JSON.stringify((await xs(H1)).body.slots) === JSON.stringify(r.body.slots));
    check('client (sans connexion) : refusé', (await xs({ 'X-Salon-Slug': 'test' })).status === 401);
    for (const s of r.body.slots) { const c = await api('GET', `/api/appointments/force-check?barber_id=b1&date=${D}&time=${s.time}&service_id=sv1`); if (!(c.body.ok && c.body.extra && !c.body.overlaps.length)) check('heure proposée acceptée : ' + s.time, false, JSON.stringify(c.body)); }
    r = await api('GET', `/api/appointments/force-check?barber_id=b1&date=${D}&time=19:45&service_id=sv1`);
    check('19:45 : le message dit le dernier départ possible', /au plus tard à 19:30/.test(r.body.error), r.body.error);
    r = await api('POST', '/api/appointments/admin-create', { client_name: 'Extra 207', service_id: 'sv1', barber_id: 'b1', date: D, time: '19:00', force: true, force_ack: true });
    check('extra de 19:00 enregistré', r.status === 200 && r.body.extra, JSON.stringify(r.body));
    check('19:00 pris : il reste 19:30', times(await xs(), 'after') === '19:30', times(await xs(), 'after'));
    sql(`DELETE FROM appointments WHERE client_name='Extra 207'`);
    sql(`UPDATE barber_schedules SET extra_off=1, extra_from=NULL, extra_to=NULL WHERE barber_id='b1' AND weekday=${WD}`);
    r = await xs(); check('« Pas d\'extra » : aucune heure, raison donnée', !r.body.slots.length && /Pas de RDV extra/.test(r.body.reason), JSON.stringify(r.body));
    sql(`UPDATE barber_schedules SET extra_off=0, extra_from='08:00', extra_to='20:00' WHERE barber_id='b1' AND weekday=${WD}`);

    if (playwright) {
      console.log('\n[B] Écrans');
      const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
      const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
      const errs = [];
      const run = async (name, px, page, open) => {
        const at = async (t) => {
          await page.evaluate(() => document.querySelectorAll('.modal-overlay').forEach((x) => x.remove()));
          await page.evaluate(open, [D, t]); await page.waitForTimeout(500);
          await page.evaluate((p) => { const c = [...document.querySelectorAll('#' + p + '-step-service [data-id]')].find((x) => x.dataset.id === 'sv1'); if (c) c.click(); }, px);
          await page.waitForTimeout(300); await page.evaluate((p) => window[p + 'GoStep']('datetime'), px); await page.waitForTimeout(1300);
        };
        await at(null);
        const vis = async () => page.$$eval('.extra-chip', (l) => l.filter((x) => x.offsetParent).map((x) => x.dataset.xt).join(' '));
        check(name + ' : « + Ajouter un RDV » sans heure propose les extras', /19:00 19:15 19:30/.test(await vis()), await vis());
        const ttl = await page.$$eval('.extra-grp-t', (l) => l.map((x) => x.textContent).join(' | '));
        check(name + ' : titres « Avant 9:30 », « Pause… », « Après 19:00 »', ttl === 'Avant 9:30 | Pause 13:00 – 14:00 | Après 19:00', ttl);
        await page.click('.extra-chip[data-xt="19:15"]'); await page.waitForTimeout(700);
        check(name + ' : heure choisie, confirmation demandée', await page.isVisible('.force-extra-box') && await page.isDisabled('.force-go') && await page.$eval('.extra-chip.sel', (x) => x.dataset.xt) === '19:15');
        if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '-' + name.replace(/ /g, '') + '.png' });
        await page.check('.force-ack input'); await page.click('.force-go'); await page.waitForTimeout(400);
        check(name + ' : passe à l\'étape suivante avec 19:15', await page.isVisible('#' + px + '-step-products'));
        await at('19:45');
        check(name + ' : 19:45 trop tard, expliqué', await page.isVisible('.extra-refus') && /au plus tard à 19:30/.test(await page.textContent('.extra-refus')));
        await at('19:00');
        check(name + ' : 19:00 touché, présélectionné comme avant', await page.isVisible('.force-extra-box') && !(await page.$('.extra-refus')) && !!(await page.$('.extra-chip.sel[data-xt="19:00"]')));
      };
      let p = await b.newPage({ viewport: { width: 1400, height: 1000 }, colorScheme: 'dark' }); p.on('pageerror', (e) => errs.push(e.message));
      await p.goto(BASE + '/dashboard.html?salon=test'); await p.waitForTimeout(1200); await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(3000);
      await run('dashboard', 'aa', p, ([d, t]) => openAdminAddAppointment(d, 'b1', t));
      for (const [name, file] of [['page Agenda', 'agenda.html'], ['caisse', 'caisse.html'], ['Mon poste', 'poste.html']]) {
        p = await b.newPage({ viewport: { width: 1200, height: 1000 } }); p.on('pageerror', (e) => errs.push(name + ' ' + e.message));
        await p.goto(BASE + '/' + file + '?salon=test'); await p.waitForTimeout(1200);
        if (file === 'poste.html') { const c = await p.$('[data-id="b1"], [data-barber="b1"]'); if (c) await c.click().catch(() => {}); await p.waitForTimeout(400); }
        for (const d of '1111') await p.click('#keypad [data-k="' + d + '"]').catch(() => {});
        await p.waitForTimeout(3000);
        await run(name, 'pa', p, ([d, t]) => { pdPrefTime = t; openPosteAddAppointment(d, 'b1'); pdPrefTime = null; });
      }
      check('aucune erreur de page', errs.length === 0, errs.join(' | '));
      await b.close();
    }
  } finally {
    sql(`DELETE FROM appointments WHERE id LIKE 't207-%' OR client_name='Extra 207'; DELETE FROM barber_schedules WHERE barber_id='b1'; INSERT INTO barber_schedules SELECT * FROM t207_s; DELETE FROM barber_breaks WHERE barber_id='b1'; INSERT INTO barber_breaks SELECT * FROM t207_b; DROP TABLE t207_s; DROP TABLE t207_b;`);
  }
  console.log('\n' + pass + ' OK, ' + fail + ' ECHEC'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

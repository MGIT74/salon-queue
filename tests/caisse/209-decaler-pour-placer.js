// « Faire de la place » : trou trop court de 5 min -> décaler le RDV voisin ET poser le nouveau en un geste (tout ou rien).
// Étiquette « Forcé » retirée dès que le RDV ne chevauche plus rien. Page Agenda, caisse, Mon poste, dashboard. Vrai serveur (3999).
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
const HA = { 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Admin-Password': 'adminpw' };
const api = async (m, p, b, h) => { const r = await fetch(BASE + p, { method: m, headers: h || HA, body: b ? JSON.stringify(b) : undefined }); let j = {}; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 350) + ']')); };
(async () => {
  const D = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), WD = new Date(D + 'T00:00:00Z').getUTCDay();
  sql(`DROP TABLE IF EXISTS t209_s; CREATE TABLE t209_s AS SELECT * FROM barber_schedules WHERE barber_id='b1'; DROP TABLE IF EXISTS t209_b; CREATE TABLE t209_b AS SELECT * FROM barber_breaks WHERE barber_id='b1';
    DELETE FROM barber_schedules WHERE barber_id='b1' AND weekday=${WD}; DELETE FROM barber_breaks WHERE barber_id='b1' AND weekday=${WD};
    INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${WD},'16:00','18:00',1);`);
  const seed = (l) => sql(`DELETE FROM appointments WHERE id LIKE 't209-%' OR client_name LIKE 'T209%';` + l.map(([i, h, n, f]) =>
    `INSERT INTO appointments (id,salon_id,barber_id,service_id,client_name,scheduled_at,status,created_at,source,forced_by,forced_at) VALUES ('t209-${i}','s1','b1','sv1','${n}','${D} ${h}:00','confirmed',NOW(),'admin',${f ? "'Alice',NOW()" : 'NULL,NULL'});`).join(''));
  const at = (i) => sql(`SELECT CONCAT(TIME_FORMAT(scheduled_at,'%H:%i'),' ',IFNULL(TIME_FORMAT(client_time,'%H:%i'),'-')) FROM appointments WHERE id='t209-${i}'`);
  const opts = async (t) => (await api('GET', `/api/appointments/nudge-options?barber_id=b1&date=${D}&service_id=sv1` + (t ? '&time=' + t : ''))).body;
  const show = (o) => (o.options || []).map((x) => x.time + '<' + x.moves.map((m) => m.client_name + m.minutes).join('+') + '>').join(' ');
  // 16:05 Ahmed – 16:35 | trou de 25 min | 17:00 Emir – 17:30 | 17:30 – 18:00 Noham
  const base = () => seed([['a', '16:05', 'Ahmed'], ['b', '17:00', 'Emir'], ['c', '17:30', 'Noham']]);
  const add = (o) => api('POST', '/api/appointments/admin-create', Object.assign({ client_name: 'T209 Sacha', service_id: 'sv1', barber_id: 'b1', date: D }, o));
  try {
    console.log('\n[A] Propositions');
    base(); let r = await opts('16:35');
    check('25 min pour 30 : décaler Ahmed (Emir est bloqué par Noham)', show(r) === '16:30<Ahmed-5>', show(r));
    seed([['a', '16:05', 'Ahmed'], ['b', '17:00', 'Emir']]); r = await opts('16:45');
    check('voisin d\'après libre aussi : les deux choix', show(r) === '16:30<Ahmed-5> 16:35<Emir5>', show(r));
    seed([['a', '16:05', 'Ahmed'], ['b', '16:55', 'Emir']]); r = await opts('16:40');
    check('10 min manquantes : les deux voisins', show(r) === '16:30<Ahmed-5+Emir5>', show(r));
    seed([['a', '16:05', 'Ahmed'], ['b', '16:50', 'Emir']]); check('15 min manquantes : rien', show(await opts('16:40')) === '', show(await opts('16:40')));
    base(); sql(`UPDATE appointments SET client_time='${D} 16:10:00' WHERE id='t209-a'`);
    check('Ahmed déjà avancé de 5 min : plus proposé', show(await opts('16:35')) === '');
    check('client (sans connexion) : refusé', (await api('GET', `/api/appointments/nudge-options?barber_id=b1&date=${D}&service_id=sv1`, null, { 'X-Salon-Slug': 'test' })).status === 401);

    console.log('\n[B] Ajout + décalage, tout ou rien');
    base(); r = await add({ time: '16:30', nudges: [{ id: 't209-a', minutes: -5 }] });
    check('RDV posé à 16:30, pas « forcé », Ahmed à 16:00 (son heure gardée)', r.status === 200 && r.body.forced === false && at('a') === '16:00 16:05' && r.body.moved.length === 1, [r.body, at('a')]);
    base(); r = await add({ time: '16:40', nudges: [{ id: 't209-a', minutes: -5 }] });
    check('ne rentre toujours pas : refusé et Ahmed remis à 16:05', r.status === 409 && at('a') === '16:05 -', [r.body, at('a')]);
    r = await add({ time: '16:30', nudges: [{ id: 't209-a', minutes: -5 }, { id: 't209-b', minutes: 5 }] });
    check('un des deux décalages impossible : rien ne bouge', r.status === 409 && at('a') === '16:05 -' && at('b') === '17:00 -', [r.body, at('a'), at('b')]);
    r = await add({ time: '16:30', nudges: [{ id: 't209-a', minutes: -20 }] });
    check('plus de 5 min : refusé', r.status === 400 && at('a') === '16:05 -', r.body);

    if (playwright) {
      const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
      const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {}); const errs = [];
      for (const [name, file, px] of [['page Agenda', 'agenda.html', 'pa'], ['caisse', 'caisse.html', 'pa'], ['Mon poste', 'poste.html', 'pa'], ['dashboard', 'dashboard.html', 'aa']]) {
        console.log('\n[C] ' + name);
        // sacha forcé à 16:30 chevauche Ahmed (fin 16:35) ; Emir 17:05 laisse un trou de 5 min.
        seed([['a', '16:05', 'Ahmed'], ['s', '16:30', 'Sacha', 1]]);
        const p = await b.newPage({ viewport: { width: 1300, height: 1000 }, colorScheme: name === 'dashboard' ? 'dark' : 'light' }); p.on('pageerror', (e) => errs.push(name + ' ' + e.message));
        await p.goto(BASE + '/' + file + '?salon=test'); await p.waitForTimeout(1200);
        if (px === 'aa') { await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2500); await p.evaluate(() => setActiveTab('rdv')); }
        else {
          for (const d of '1111') await p.click('#keypad [data-k="' + d + '"]').catch(() => {});
          await p.waitForTimeout(2500); await p.evaluate((f) => { if (f === 'poste.html') gotoAgenda(); else doSwitchCaisseTab('agenda'); }, file);
        }
        const load = async () => { await p.evaluate((d) => { if (typeof invalidateAgendaCache === 'function') invalidateAgendaCache(); if (typeof calMonthCache === 'object') Object.keys(calMonthCache).forEach((k) => delete calMonthCache[k]); pdShowDay(d); }, D); await p.waitForTimeout(1800); };
        await p.waitForTimeout(1500); await load();
        const tag = () => p.evaluate(() => { const x = document.querySelector('.pd-block[data-id="t209-s"]'); return x ? (x.querySelector('.pd-forced-tag') ? 'forcé' : 'normal') : 'absent'; });
        const t1 = await tag(); await p.evaluate(() => pdNudge('t209-a', -5)); await p.waitForTimeout(1500); const t2 = await tag();
        check('étiquette « Forcé » : affichée, puis enlevée dès qu\'Ahmed est décalé', t1 === 'forcé' && t2 === 'normal', t1 + ' / ' + t2);
        base(); await load();
        await p.locator('.pd-free', { hasText: 'Libre · 25 min' }).first().click({ position: { x: 20, y: 12 } }).catch(async () => { await p.evaluate((d) => { pdPrefTime = '16:35'; openPosteAddAppointment(d, 'b1'); pdPrefTime = null; }, D); });
        await p.waitForTimeout(400);
        await p.evaluate((x) => { const c = [...document.querySelectorAll('#' + x + '-step-service [data-id]')].find((y) => y.dataset.id === 'sv1'); if (c) c.click(); }, px);
        await p.waitForTimeout(250); await p.evaluate((x) => window[x + 'GoStep']('datetime'), px); await p.waitForTimeout(1300);
        const txt = await p.evaluate(() => { const n = document.querySelector('.nudge-list'); return n && n.style.display !== 'none' ? n.innerText.replace(/\s+/g, ' ') : ''; });
        check('trou trop court : « 16:30 – 17:00, Ahmed 16:05 → 16:00 » proposé', /16:30 – 17:00/.test(txt) && /Ahmed 16:05 → 16:00/.test(txt), txt);
        if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + '-' + file.replace('.html', '') + '.png' });
        await p.click('.nudge-opt'); await p.waitForTimeout(400);
        check('rien ne bouge avant d\'enregistrer', at('a') === '16:05 -');
        await p.evaluate((x) => window[x + 'GoStep']('client'), px); await p.waitForTimeout(400);
        await p.fill('#' + px + '-name', 'T209 Sacha'); await p.click('#' + px + '-save-btn'); await p.waitForTimeout(1800);
        const row = sql("SELECT CONCAT(TIME_FORMAT(scheduled_at,'%H:%i'),' ',IFNULL(forced_by,'-')) FROM appointments WHERE client_name='T209 Sacha'");
        check('enregistré : Sacha à 16:30 sans « Forcé », Ahmed à 16:00', row === '16:30 -' && at('a') === '16:00 16:05', row + ' / ' + at('a'));
        await p.close();
      }
      check('aucune erreur de page', !errs.length, errs.join(' | '));
      await b.close();
    }
  } finally {
    sql(`DELETE FROM appointments WHERE id LIKE 't209-%' OR client_name LIKE 'T209%'; DELETE FROM barber_schedules WHERE barber_id='b1'; INSERT INTO barber_schedules SELECT * FROM t209_s; DELETE FROM barber_breaks WHERE barber_id='b1'; INSERT INTO barber_breaks SELECT * FROM t209_b; DROP TABLE t209_s; DROP TABLE t209_b;`);
  }
  console.log('\n' + pass + ' OK, ' + fail + ' ECHEC'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

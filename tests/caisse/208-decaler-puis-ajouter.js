// Décaler un RDV de 5 min puis toucher le trou « Libre » : si la prestation y tient, l'heure est choisie d'office,
// où qu'on touche dans le trou, sans « Forcer ». Agenda de la caisse, de Mon poste et du dashboard. Vrai serveur (3999).
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(x).slice(0, 300) + ']')); };
(async () => {
  if (!playwright) { console.log('Chromium indisponible\n0 OK, 0 ECHEC'); process.exit(0); }
  const D = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), WD = new Date(D + 'T00:00:00Z').getUTCDay();
  const oldStep = sql("SELECT value FROM settings WHERE salon_id='s1' AND settings.key='rdv_slot_step_min'");
  const setStep = (v) => sql(`DELETE FROM settings WHERE salon_id='s1' AND settings.key='rdv_slot_step_min';` + (v ? `INSERT INTO settings (salon_id, settings.key, value) VALUES ('s1','rdv_slot_step_min','${v}');` : ''));
  sql(`DROP TABLE IF EXISTS t208_s; CREATE TABLE t208_s AS SELECT * FROM barber_schedules WHERE barber_id='b1'; DROP TABLE IF EXISTS t208_b; CREATE TABLE t208_b AS SELECT * FROM barber_breaks WHERE barber_id='b1';
    DELETE FROM barber_schedules WHERE barber_id='b1' AND weekday=${WD}; DELETE FROM barber_breaks WHERE barber_id='b1' AND weekday=${WD};
    INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${WD},'14:00','19:00',1);`);
  // Trou de 25 min (16:35 – 17:00) pour une coupe de 30 min : il faut avancer Ahmed de 5 min.
  const reset = () => sql(`DELETE FROM appointments WHERE id LIKE 't208-%';` + [['a', '16:05', 'Ahmed'], ['b', '17:00', 'Emir']].map(([i, h, n]) =>
    `INSERT INTO appointments (id,salon_id,barber_id,service_id,client_name,scheduled_at,status,created_at,source) VALUES ('t208-${i}','s1','b1','sv1','${n}','${D} ${h}:00','confirmed',NOW(),'admin');`).join(''));
  const errs = [];
  try {
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
    const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    for (const [name, file, px, step] of [['caisse', 'caisse.html', 'pa', 15], ['caisse', 'caisse.html', 'pa', 5], ['page Agenda', 'agenda.html', 'pa', 15], ['Mon poste', 'poste.html', 'pa', 10], ['dashboard', 'dashboard.html', 'aa', 15]]) {
      setStep(step); reset();
      const p = await b.newPage({ viewport: { width: 1300, height: 1000 } }); p.on('pageerror', (e) => errs.push(name + ' ' + e.message));
      await p.goto(BASE + '/' + file + '?salon=test'); await p.waitForTimeout(1200);
      if (file === 'dashboard.html') { await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2500); await p.evaluate(() => setActiveTab('rdv')); }
      else {
        for (const d of '1111') await p.click('#keypad [data-k="' + d + '"]').catch(() => {});
        await p.waitForTimeout(2500);
        await p.evaluate((f) => { if (f === 'poste.html') gotoAgenda(); else doSwitchCaisseTab('agenda'); }, file);
      }
      await p.waitForTimeout(1500); await p.evaluate((d) => pdShowDay(d), D); await p.waitForTimeout(1800);
      const lbl = name + ' (pas ' + step + ' min)';
      const t0 = Date.now();
      await p.evaluate(() => { pdNudge('t208-a', -5); });
      await p.waitForFunction(() => [...document.querySelectorAll('.pd-free')].some((x) => /Libre · 30 min/.test(x.textContent)), null, { timeout: 5000 }).catch(() => {});
      const ms = Date.now() - t0;
      const gap = p.locator('.pd-free', { hasText: 'Libre · 30 min' }).first();
      check(lbl + ' : après le décalage, « Libre · 30 min » tout de suite (' + ms + ' ms)', await gap.count() === 1 && ms < 2000, ms);
      for (const [where, k] of [['en haut', 0.03], ['au milieu', 0.5], ['en bas', 0.95]]) {
        const h = (await gap.boundingBox()).height;
        await gap.click({ position: { x: 20, y: Math.max(1, h * k) } }); await p.waitForTimeout(400);
        await p.evaluate((x) => { const c = [...document.querySelectorAll('#' + x + '-step-service [data-id]')].find((y) => y.dataset.id === 'sv1'); if (c) c.click(); }, px);
        await p.waitForTimeout(250); await p.evaluate((x) => window[x + 'GoStep']('datetime'), px); await p.waitForTimeout(1100);
        const r = await p.evaluate((x) => { const w = document.querySelector('#' + x + '-force'), n = document.querySelector('#' + x + '-dt-next'), s = document.querySelector('#' + x + '-slots .sel');
          return { force: w && w.style.display !== 'none' ? w.innerText.slice(0, 40) : '', next: n && n.style.display !== 'none' ? n.textContent : '', sel: s ? s.dataset.time : '' }; }, px);
        check(lbl + ' : trou touché ' + where + ' → 16:30 choisi, pas de « Forcer »', r.sel === '16:30' && /16:30/.test(r.next) && !r.force, JSON.stringify(r));
        await p.evaluate(() => document.querySelectorAll('.modal-overlay').forEach((x) => x.remove()));
      }
      if (name === 'caisse' && step === 5) {
        // Trou vraiment trop court (25 min pour 30) : « Forcer » reste proposé.
        await p.evaluate(() => { pdNudge('t208-a', 5); }); await p.waitForTimeout(1200);
        const g2 = p.locator('.pd-free', { hasText: 'Libre · 25 min' }).first();
        if (await g2.count()) {
          await g2.click({ position: { x: 20, y: 3 } }); await p.waitForTimeout(400);
          await p.evaluate(() => { const c = [...document.querySelectorAll('#pa-step-service [data-id]')].find((y) => y.dataset.id === 'sv1'); if (c) c.click(); });
          await p.waitForTimeout(250); await p.evaluate(() => paGoStep('datetime')); await p.waitForTimeout(1200);
          const t = await p.evaluate(() => { const w = document.querySelector('#pa-force'); return w.style.display !== 'none' ? w.innerText : ''; });
          check('trou trop court : « Forcer » toujours proposé, à partir du début du trou', /Forcer/.test(t) && /16:35/.test(t), t);
        } else console.log('  (trou de 25 min non affiché : rien de plus court que 30 min)');
      }
      await p.close();
    }
    check('aucune erreur de page', !errs.length, errs.join(' | '));
    await b.close();
  } finally {
    setStep(oldStep);
    sql(`DELETE FROM appointments WHERE id LIKE 't208-%'; DELETE FROM barber_schedules WHERE barber_id='b1'; INSERT INTO barber_schedules SELECT * FROM t208_s; DELETE FROM barber_breaks WHERE barber_id='b1'; INSERT INTO barber_breaks SELECT * FROM t208_b; DROP TABLE t208_s; DROP TABLE t208_b;`);
  }
  console.log('\n' + pass + ' OK, ' + fail + ' ECHEC'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

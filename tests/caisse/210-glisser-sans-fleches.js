// Agenda : décaler un RDV de 5 min sans flèches. Souris : glisser. Doigt : maintenir puis glisser ; toucher court = fiche ;
// balayage = défilement. Fiche : « Avancer à » / « Reculer à ». Page Agenda, caisse, Mon poste, dashboard. Vrai serveur (3999).
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const BASE = 'http://127.0.0.1:3999';
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 300) + ']')); };
(async () => {
  if (!playwright) { console.log('Chromium indisponible\n0 OK, 0 ECHEC'); process.exit(0); }
  const D = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), WD = new Date(D + 'T00:00:00Z').getUTCDay();
  sql(`DROP TABLE IF EXISTS t210_s; CREATE TABLE t210_s AS SELECT * FROM barber_schedules WHERE barber_id='b1'; DROP TABLE IF EXISTS t210_b; CREATE TABLE t210_b AS SELECT * FROM barber_breaks WHERE barber_id='b1';
    DELETE FROM barber_schedules WHERE barber_id='b1' AND weekday=${WD}; DELETE FROM barber_breaks WHERE barber_id='b1' AND weekday=${WD};
    INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'b1',${WD},'09:00','19:00',1);`);
  // amir (10:20) peut bouger des deux côtés ; Remi / Tom collés à leurs voisins ne bougent pas.
  const reset = () => sql(`DELETE FROM appointments WHERE id LIKE 't210-%';` + [['r', '09:00', 'Remi'], ['t', '09:30', 'Tom'], ['a', '10:20', 'Amir']].map(([i, h, n]) =>
    `INSERT INTO appointments (id,salon_id,barber_id,service_id,client_name,scheduled_at,status,created_at,source) VALUES ('t210-${i}','s1','b1','sv1','${n}','${D} ${h}:00','confirmed',NOW(),'admin');`).join(''));
  const at = () => sql("SELECT TIME_FORMAT(scheduled_at,'%H:%i') FROM appointments WHERE id='t210-a'");
  const errs = [];
  try {
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim();
    const b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    for (const [name, file, touch] of [['page Agenda', 'agenda.html', true], ['caisse', 'caisse.html', false], ['caisse tactile', 'caisse.html', true], ['Mon poste', 'poste.html', true], ['dashboard', 'dashboard.html', false], ['dashboard tactile', 'dashboard.html', true]]) {
      console.log('\n[' + name + (touch ? ', au doigt' : ', à la souris') + ']');
      reset();
      const c = await b.newContext({ viewport: { width: 1200, height: 800 }, hasTouch: touch, isMobile: touch });
      const p = await c.newPage(); p.on('pageerror', (e) => errs.push(name + ' ' + e.message));
      await p.goto(BASE + '/' + file + '?salon=test'); await p.waitForTimeout(1200);
      if (file === 'dashboard.html') { await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); await p.waitForTimeout(2500); await p.evaluate(() => setActiveTab('rdv')); }
      else {
        await p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); });
        await p.waitForTimeout(2500); await p.evaluate((f) => { if (f === 'poste.html') gotoAgenda(); else doSwitchCaisseTab('agenda'); }, file);
      }
      await p.waitForTimeout(1500);
      const load = async () => { await p.evaluate((d) => { if (typeof invalidateAgendaCache === 'function') invalidateAgendaCache(); Object.keys(calMonthCache).forEach((k) => delete calMonthCache[k]); pdShowDay(d); }, D); await p.waitForTimeout(1500); await p.evaluate(() => document.querySelector('.pd-block[data-id="t210-a"]').scrollIntoView({ block: 'center' })); await p.waitForTimeout(300); };
      await load();
      const st = () => p.evaluate(() => { const x = document.querySelector('.pd-block[data-id="t210-a"]'), g = document.querySelector('.pd-ghost'), r = x.getBoundingClientRect(); return { cls: x.className, to: x.getAttribute('data-to'), t: x.querySelector('.t').textContent, ghost: !!g, x: r.left + r.width / 2, y: r.top + r.height / 2, step: 5 * Number(document.querySelector('.pd-grid').dataset.px) }; });
      const drawer = () => p.evaluate(() => !!document.querySelector('.appt-drawer-backdrop.on, .drawer-backdrop.on, #client-drawer.on, .appt-drawer.on, .drawer.on'));
      let s = await st();
      check('plus de flèches dans les blocs ; Tom (collé) ne bouge que s\'il a la place', !(await p.$('.pd-nudge, .pd-nudges')) && /can-nudge/.test(s.cls) && !(await p.$('.pd-block.can-nudge[data-id="t210-r"]')), s.cls);
      const cdp = touch ? await c.newCDPSession(p) : null;
      const T = (type, y, x = s.x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      const drag = async (dy, shot) => {
        s = await st();
        if (touch) { await T('touchStart', s.y); await p.waitForTimeout(600); const l = await st(); check('maintien : le bloc se soulève', /dragging/.test(l.cls) && l.ghost, l); for (let i = 1; i <= 5; i++) { await T('touchMove', s.y + dy * i / 5); await p.waitForTimeout(30); } }
        else { await p.mouse.move(s.x, s.y); await p.mouse.down(); for (let i = 1; i <= 5; i++) await p.mouse.move(s.x, s.y + dy * i / 5); }
        await p.waitForTimeout(80); const m = await st();
        if (shot && process.env.SHOT) await p.screenshot({ path: process.env.SHOT + '-' + name.replace(/ /g, '') + '.png' });
        if (touch) await T('touchEnd'); else await p.mouse.up();
        await p.waitForTimeout(1500); return m;
      };
      const y0 = await p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; });
      let m = await drag(-s.step * 3, true);
      check('glisser vers le haut : 10:15 – 10:45 en direct, « −5 min », pointillés', /^10:15 – 10:45/.test(m.t) && m.to === '−5 min' && m.ghost, m);
      check('jamais plus de 5 min ; enregistré à 10:15, la fiche ne s\'ouvre pas', at() === '10:15' && !(await drawer()) && !(await p.$('.pd-ghost')), at());
      if (touch) check('l\'agenda n\'a pas défilé pendant le glisser', Math.abs(await p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; }) - y0) < 3);
      reset(); await load(); m = await drag(3);
      check('relâché sans vraiment bouger : rien ne change', at() === '10:20' && !/dragging/.test((await st()).cls) && /^10:20 – 10:50/.test((await st()).t), at());
      if (!touch) { await p.evaluate(() => (typeof closeApptDrawer === 'function' ? closeApptDrawer() : 0)); await p.waitForTimeout(500); }   // simple clic : la fiche s'était ouverte
      if (touch) {
        reset(); await load(); s = await st(); const sc = () => p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; });
        const before = await sc(); await T('touchStart', s.y); for (let i = 1; i <= 8; i++) { await T('touchMove', s.y - i * 12); await p.waitForTimeout(16); } await T('touchEnd'); await p.waitForTimeout(700);
        check('balayage rapide sur un RDV : l\'agenda défile, rien n\'est décalé', at() === '10:20' && Math.abs(await sc() - before) > 20, [at(), before, await sc()]);
      }
      if (touch) {
        // Doigt qui tremble pendant le maintien, puis vrai glisser : le bloc se décolle quand même.
        reset(); await load(); s = await st(); let y1 = await p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; });
        await T('touchStart', s.y); for (const k of [3, -4, 6, -5]) { await p.waitForTimeout(80); await T('touchMove', s.y + k, s.x + k); } await p.waitForTimeout(200);
        const l = await st(), tipTxt = () => p.evaluate(() => { const t = document.querySelector('.pd-drag-tip'); if (!t) return ''; const r = t.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight ? t.textContent : 'hors écran'; });
        check('doigt qui tremble : décollé quand même, bulle visible', /dragging/.test(l.cls) && /Glissez de 5 min/.test(await tipTxt()), [l, await tipTxt()]);
        // L'agenda se redessine pendant qu'on tient le bloc.
        await p.evaluate(() => renderCalDay()); for (let i = 1; i <= 4; i++) { await T('touchMove', s.y + i * 8); await p.waitForTimeout(30); }
        const m2 = await st(), tt = await tipTxt(); if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + '-tient-' + name.replace(/ /g, '') + '.png' });
        await T('touchEnd'); await p.waitForTimeout(1500);
        check('agenda redessiné pendant le geste : le glisser continue, enregistré à 10:25', /dragging/.test(m2.cls) && /^10:25 – 10:55/.test(tt) && at() === '10:25', [m2, tt, at()]);
        check('l\'agenda n\'a pas défilé', Math.abs(await p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; }) - y1) < 3);
        // Agenda zoomé (il défile dans son cadre) et GRAND glisser, doigt rapide : rien d'autre que le RDV ne doit bouger.
        reset(); await load();
        const zoom = (to) => p.evaluate((max) => { const z = [...document.querySelectorAll('input[type=range]')].filter((x) => x.offsetParent).pop(); if (z.dataset.v0 === undefined) window.__z0 = window.__z0 || z.value; z.value = max ? z.max : window.__z0; ['input', 'change'].forEach((k) => z.dispatchEvent(new Event(k, { bubbles: true }))); }, to);
        await zoom(true); await p.waitForTimeout(900); await p.evaluate(() => document.querySelector('.pd-block[data-id="t210-a"]').scrollIntoView({ block: 'center' })); await p.waitForTimeout(400);
        const other = () => p.evaluate(() => { const o = document.querySelector('.pd-block[data-id="t210-t"]').getBoundingClientRect(), x = document.querySelector('.pd-xs'); return { y: Math.round(o.top), st: x.scrollTop, can: x.scrollHeight - x.clientHeight, ov: x.style.overflow }; });
        for (const dir of [-1, 1]) {
          reset(); await load(); await p.evaluate(() => document.querySelector('.pd-block[data-id="t210-a"]').scrollIntoView({ block: 'center' })); await p.waitForTimeout(300);
          s = await st(); const o1 = await other(); await T('touchStart', s.y); await p.waitForTimeout(400);
          let worst = 0; for (let i = 1; i <= 40; i++) { T('touchMove', s.y + dir * i * 5); await p.waitForTimeout(12); if (i % 8 === 0) worst = Math.max(worst, Math.abs((await other()).y - o1.y)); }
          await p.waitForTimeout(150); worst = Math.max(worst, Math.abs((await other()).y - o1.y)); await T('touchEnd'); await p.waitForTimeout(1300); const o2 = await other();
          check('agenda zoomé, glisser de 200 px vers le ' + (dir < 0 ? 'haut' : 'bas') + ' : le reste de l\'agenda ne bouge pas (' + worst + ' px)', o1.can > 100 && worst === 0 && at() === (dir < 0 ? '10:15' : '10:25'), [o1, worst, at()]);
          check('après avoir lâché : même position, l\'agenda peut de nouveau défiler', Math.abs(o2.st - o1.st) < 2 && o2.ov !== 'hidden', [o1, o2]);
        }
        s = await st(); const b1 = await other(); await T('touchStart', s.y); for (let i = 1; i <= 15; i++) { await T('touchMove', s.y - i * 12); await p.waitForTimeout(12); } await T('touchEnd'); await p.waitForTimeout(500);
        check('agenda zoomé, balayage : défile toujours', Math.abs((await other()).st - b1.st) > 60, [b1, await other()]);
        await zoom(false); await p.waitForTimeout(700);
        // RDV collé entre deux autres : il se décolle, résiste, et dit pourquoi.
        sql(`DELETE FROM appointments WHERE id LIKE 't210-%';` + [['r', '09:00', 'Remi'], ['a', '09:30', 'Amir'], ['t', '10:00', 'Tom']].map(([i, h, n]) => `INSERT INTO appointments (id,salon_id,barber_id,service_id,client_name,scheduled_at,status,created_at,source) VALUES ('t210-${i}','s1','b1','sv1','${n}','${D} ${h}:00','confirmed',NOW(),'admin');`).join(''));
        await load(); s = await st(); y1 = await p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; });
        await T('touchStart', s.y); await p.waitForTimeout(450); const g = await st(); for (let i = 1; i <= 5; i++) { await T('touchMove', s.y - i * 10); await p.waitForTimeout(30); }
        const gt = await tipTxt(); await T('touchEnd'); await p.waitForTimeout(400);
        check('RDV collé : se décolle, « Pas de place », ne bouge pas, message clair, pas de défilement', /dragging/.test(g.cls) && gt === 'Pas de place' && at() === '09:30' && /Pas de place avant ce RDV/.test(await p.evaluate(() => document.body.innerText)) && Math.abs(await p.evaluate(() => { let t = window.scrollY; document.querySelectorAll('*').forEach((e) => { t += e.scrollTop || 0; }); return t; }) - y1) < 3, [g, gt, at()]);
        check('plus rien ne traîne à l\'écran', await p.evaluate(() => !document.querySelector('.pd-drag-tip, .pd-ghost, .pd-block.dragging, .pd-block.pressing')));
        reset();
      }
      await load(); s = await st();
      if (touch) await p.touchscreen.tap(s.x, s.y); else await p.mouse.click(s.x, s.y);
      await p.waitForTimeout(1000);
      const row = () => p.evaluate(() => { const r = document.getElementById('ad-nudge-row'); return r && r.offsetParent && r.getBoundingClientRect().right <= innerWidth + 1 ? r.innerText.replace(/\s+/g, ' ').trim() : ''; });
      check(touch ? 'toucher court : la fiche s\'ouvre, avec les deux boutons' : 'clic : la fiche s\'ouvre, avec les deux boutons', await row() === 'Avancer à 10:15 Reculer à 10:25', await row());
      if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + '-fiche-' + name.replace(/ /g, '') + '.png' });
      await p.click('#ad-nudge-row button >> nth=1'); await p.waitForTimeout(1500);
      check('« Reculer à 10:25 » : enregistré', at() === '10:25', at());
      await p.evaluate(() => openPosteClientDrawer('t210-a')); await p.waitForTimeout(500);
      check('déjà décalé : seulement « Remettre à l\'heure du client »', await row() === '' && /10:20/.test(await p.textContent('#ad-restore-time')), await row());
      await c.close();
    }
    check('aucune erreur de page', !errs.length, errs.join(' | '));
    await b.close();
  } finally {
    sql(`DELETE FROM appointments WHERE id LIKE 't210-%'; DELETE FROM barber_schedules WHERE barber_id='b1'; INSERT INTO barber_schedules SELECT * FROM t210_s; DELETE FROM barber_breaks WHERE barber_id='b1'; INSERT INTO barber_breaks SELECT * FROM t210_b; DROP TABLE t210_s; DROP TABLE t210_b;`);
  }
  console.log('\n' + pass + ' OK, ' + fail + ' ECHEC'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

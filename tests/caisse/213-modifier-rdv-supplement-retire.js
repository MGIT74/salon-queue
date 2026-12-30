// RDV qui contient un supplément (ou une prestation) retiré du catalogue depuis : avant, « Modifier la prestation »
// répondait « Supplément invalide ou indisponible dans ce salon » sans montrer lequel, et « Déplacer » échouait aussi.
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 400) + ']')); };
const U = 'http://127.0.0.1:3999';
const call = async (method, url, body, h) => { const r = await fetch(U + url, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Salon-Slug': 'test', 'X-Barber-Id': 'b1', 'X-Barber-Pin': '1111' }, h), body: body ? JSON.stringify(body) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
const DAY = new Date(Date.now() + 41 * 864e5).toISOString().slice(0, 10);
const clean = () => sql("DELETE FROM appointments WHERE id LIKE 't213%'; DELETE FROM barber_extra_exclusions WHERE extra_id LIKE 't213%'; DELETE FROM barber_service_exclusions WHERE service_id LIKE 't213%'; DELETE FROM extras WHERE id LIKE 't213%'; DELETE FROM services WHERE id LIKE 't213%';");
const extrasOf = (id) => sql("SELECT IFNULL(GROUP_CONCAT(extra_id ORDER BY extra_id),'') FROM appointment_extras WHERE appointment_id='" + id + "'");
const reset = () => sql("DELETE FROM appointment_extras WHERE appointment_id='t213-a'; INSERT INTO appointment_extras (appointment_id,extra_id) VALUES ('t213-a','t213-soin'),('t213-a','t213-bougie'); UPDATE appointments SET service_id='sv1', barber_id='b1', scheduled_at='" + DAY + " 10:00:00' WHERE id='t213-a';");
(async () => {
  const sched = sql("SELECT GROUP_CONCAT(CONCAT_WS(',',QUOTE(id),QUOTE(barber_id),weekday,QUOTE(start_time),QUOTE(end_time),active) SEPARATOR '),(') FROM barber_schedules WHERE barber_id IN ('b1','b2')");
  let b = null;
  try {
    clean();
    sql("DELETE FROM barber_schedules WHERE barber_id IN ('b1','b2'); UPDATE barbers SET accepts_appointments=1 WHERE id IN ('b1','b2');" + [0, 1, 2, 3, 4, 5, 6].map((w) => ['b1', 'b2'].map((x) => `INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (UUID(),'${x}',${w},'09:00','19:00',1);`).join('')).join(''));
    sql(`INSERT INTO extras (id,salon_id,name,duration_min,price_cents,active,deleted_at) VALUES ('t213-soin','s1','T213 Soin',10,400,0,NOW()),('t213-bougie','s1','T213 Bougie',10,500,1,NULL),('t213-autre','s1','T213 Autre retiré',10,500,0,NULL);
      INSERT INTO services (id,salon_id,name,duration_min,price_cents,active) VALUES ('t213-sv','s1','T213 Coupe retirée',40,2500,0);
      INSERT INTO appointments (id,salon_id,barber_id,client_name,service_id,scheduled_at,status,cancel_token) VALUES ('t213-a','s1','b1','T213 Aron','sv1','${DAY} 10:00:00','confirmed','tok213a');`);
    reset();
    const P = '/api/appointments/t213-a/services';
    console.log('\n[1] Serveur');
    let r = await call('PUT', P, { service_id: 'sv1', extras: ['t213-soin'] }); check('garder le supplément retiré, enlever l\'autre', r.s === 200 && extrasOf('t213-a') === 't213-soin', r.j);
    r = await call('PUT', P, { service_id: 'sv1', extras: [] }); check('enlever tous les suppléments', r.s === 200 && extrasOf('t213-a') === '', r.j);
    r = await call('PUT', P, { service_id: 'sv1', extras: ['t213-soin'] }); check('une fois enlevé, il ne peut plus être remis', r.s === 400, r.j);
    reset(); r = await call('PUT', P, { service_id: 'sv1', extras: ['t213-soin', 't213-autre'] }); check('un autre supplément retiré, absent du RDV : refusé', r.s === 400 && extrasOf('t213-a') === 't213-bougie,t213-soin', r.j);
    r = await call('POST', '/api/appointments/admin-create', { service_id: 'sv1', extras: ['t213-soin'], barber_id: 'b1', date: DAY, time: '15:00', client_name: 'T213 Neuf' }); check('nouveau RDV avec un supplément retiré : toujours refusé', r.s >= 400, r);
    r = await call('GET', '/api/appointments/availability?date=' + DAY + '&service_id=sv1&barber_id=b1&extras=t213-soin'); check('réservation en ligne : toujours refusé', r.s === 400, r);
    r = await call('GET', '/api/appointments/availability?date=' + DAY + '&service_id=sv1&barber_id=b2&exclude_appointment_id=t213-a'); check('« Déplacer » : les créneaux s\'affichent, bonne durée', r.s === 200 && r.j.slots.length > 0 && r.j.duration_min === 50, r.j);
    r = await call('PUT', '/api/appointments/t213-a/reschedule', { date: DAY, time: '14:00', barber_id: 'b1' }); check('« Déplacer » enregistre, suppléments gardés', r.s === 200 && extrasOf('t213-a') === 't213-bougie,t213-soin', r.j);
    reset(); sql("INSERT INTO appointments (id,salon_id,barber_id,client_name,service_id,scheduled_at,status,cancel_token) VALUES ('t213-b','s1','b1','T213 Suivant','sv1','" + DAY + " 10:40:00','confirmed','tok213b')");
    r = await call('PUT', P, { service_id: 'sv1', extras: ['t213-soin'] }); check('RDV raccourci : aucune fausse alerte « ça déborde »', r.s === 200, r.j); sql("DELETE FROM appointments WHERE id='t213-b'");
    reset(); sql("INSERT INTO barber_extra_exclusions (barber_id,extra_id) VALUES ('b1','t213-bougie'),('b2','t213-bougie')");
    r = await call('PUT', P, { service_id: 'sv1', extras: ['t213-bougie'] }); check('supplément que ce coiffeur ne fait plus : même tolérance', r.s === 200, r.j);
    r = await call('PUT', '/api/appointments/t213-a/reschedule', { date: DAY, time: '14:00', barber_id: 'b2' }); check('mais pas vers un collègue qui ne le fait pas', r.s === 409, r.j);
    sql("DELETE FROM barber_extra_exclusions WHERE extra_id LIKE 't213%'"); reset(); sql("UPDATE appointments SET service_id='t213-sv' WHERE id='t213-a'");
    r = await call('PUT', P, { service_id: 't213-sv', extras: [] }); check('prestation retirée : on peut enlever un supplément sans la changer', r.s === 200, r.j);

    console.log('\n[2] Écrans : comme sur la vidéo');
    if (playwright) {
      const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim(); b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
      const errs = [], pin = (p) => p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); });
      for (const [nom, url, prep] of [['page Agenda', '/agenda.html', pin], ['caisse', '/caisse.html', pin], ['Mon poste', '/poste.html', pin], ['dashboard', '/dashboard.html', async (p) => { await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); }]]) {
        reset(); const p = await (await b.newContext({ viewport: { width: 1200, height: 850 } })).newPage(); p.on('pageerror', (e) => errs.push(nom + ' ' + e.message));
        await p.goto(U + url + '?salon=test'); await p.waitForTimeout(1000); await prep(p); await p.waitForTimeout(2500);
        const ok = await p.evaluate(async (day) => {
          const call = typeof barberApi === 'function' ? barberApi : api, r = await call('/api/appointments?from=' + day + '&to=' + day + '&all=1'), a = (r.items || []).find((x) => x.id === 't213-a'); if (!a) return 'RDV absent : ' + JSON.stringify(r).slice(0, 200);
          const cat = typeof catalog !== 'undefined' && catalog.services && catalog.services.length ? catalog : { services, extras, products };
          openApptServicesEditor(a, { call, actingAs: typeof barberApi === 'function' ? a.barber_id : undefined, services: cat.services, extras: cat.extras, products: cat.products, barbers: typeof allBarbers !== 'undefined' && allBarbers ? allBarbers : barbers, onSaved() { window.__saved = 1; } }); return true;
        }, DAY);
        if (ok !== true) { check(nom + ' : fenêtre ouverte', false, ok); continue; }
        const c = p.locator('#ase-extras-grid [data-id="t213-soin"]');
        check(nom + ' : supplément retiré visible, coché, « plus proposé »', await c.count() === 1 && await c.getAttribute('aria-pressed') === 'true' && /plus proposé/.test(await c.innerText()));
        if (process.env.SHOT_DIR && nom === 'page Agenda') { await c.scrollIntoViewIfNeeded(); await p.screenshot({ path: process.env.SHOT_DIR + '/retire.png' }); }
        await c.click(); await p.click('#ase-extras-grid [data-id="t213-bougie"]'); await p.click('#ase-save'); await p.waitForTimeout(1200);
        check(nom + ' : tout décoché puis « Enregistrer » : c\'est enregistré', await p.evaluate(() => window.__saved === 1) && extrasOf('t213-a') === '', extrasOf('t213-a')); await p.context().close();
      }
      check('aucune erreur JavaScript', !errs.length, errs);
    }
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); clean(); sql("DELETE FROM barber_schedules WHERE barber_id IN ('b1','b2');" + (sched && sched !== 'NULL' ? 'INSERT INTO barber_schedules (id,barber_id,weekday,start_time,end_time,active) VALUES (' + sched + ')' : '')); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

// Cartes fines (bandeau de 40 px) : caisse + « Ajouter un RDV » + « Modifier la prestation », sur les 4 écrans de l'équipe.
// Les écrans des clients (borne, réservation, espace client) gardent les grandes cartes. Vrai serveur (3999).
const { execSync } = require('child_process');
let playwright = null; try { playwright = require('playwright'); } catch (e) { try { playwright = require(execSync('npm root -g').toString().trim() + '/playwright'); } catch (e2) {} }
const sql = (q) => execSync('mariadb --default-character-set=utf8mb4 -uroot salonq -N', { input: q }).toString().trim();
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (ok ? '' : '  [' + String(typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 500) + ']')); };
const U = 'http://127.0.0.1:3999', SHOT = process.env.SHOT_DIR, D = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
const IMG = "data:image/svg+xml;utf8,<svg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 40 40%27><rect x=%2714%27 y=%276%27 width=%2712%27 height=%2728%27 fill=%27%23a33%27/></svg>";
const clean = () => sql("DELETE FROM appointments WHERE id='t214-a'; DELETE FROM extras WHERE id LIKE 't214%'; DELETE FROM products WHERE id LIKE 't214%'; DELETE FROM services WHERE id LIKE 't214%'; DELETE FROM cash_closings WHERE salon_id='s1';");
(async () => {
  if (!playwright) { console.log('Chromium indisponible\n0 OK, 0 ECHEC'); process.exit(0); }
  let b = null; const errs = [];
  try {
    clean();
    const names = ['Coupe homme + Shampoing', 'Coupe enfant -18', 'Coupe enfant -18 + Shampoing', 'Coupe + barbe', 'Coupe + barbe + shampoing', 'Barbe', 'Barbe premium', 'Coupe étudiant', 'Rasage', 'Coloration', 'Coupe longue', 'Dégradé', 'Contours', 'Coupe senior', 'Lissage'];
    sql('INSERT INTO services (id,salon_id,name,duration_min,price_cents,active) VALUES ' + names.map((n, i) => `('t214-s${i}','s1','${n}',${15 + i * 5},${1000 + i * 100},1)`).join(',') + `;
      INSERT INTO extras (id,salon_id,name,duration_min,price_cents,active) VALUES ('t214-e1','s1','Épilation cire (oreilles, pommettes, nez)',10,500,1),('t214-e2','s1','Mèches blanches long',150,10000,1),('t214-e3','s1','T214 Retiré',10,500,0);
      INSERT INTO products (id,salon_id,name,price_cents,online_bookable,stock_enabled,stock_quantity,image_url) VALUES ('t214-p1','s1','Hair magic retouch black',1500,1,1,2,"${IMG}"),('t214-p2','s1','Peigne volume',800,1,1,0,"${IMG}"),('t214-p3','s1','Gel sans photo',900,1,0,0,NULL);
      INSERT INTO appointments (id,salon_id,barber_id,client_name,service_id,scheduled_at,status,cancel_token) VALUES ('t214-a','s1','b1','T214 Client','sv1','${D} 11:00:00','confirmed','tok214');
      INSERT INTO appointment_extras (appointment_id,extra_id) VALUES ('t214-a','t214-e1'),('t214-a','t214-e3');`);
    const exe = execSync('ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1').toString().trim(); b = await playwright.chromium.launch(exe ? { executablePath: exe } : {});
    // Mesures d'une grille : tout doit tenir dans sa carte, rien ne se chevauche.
    const look = (p, sel) => p.evaluate((sel) => {
      const g = document.querySelector(sel), R = (e) => e.getBoundingClientRect(), hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1, bad = [];
      const cards = [...g.querySelectorAll('.item-card')].filter((c) => c.offsetParent);
      cards.forEach((c) => {
        const k = R(c), n = c.querySelector('.item-name').textContent, el = { nom: '.item-name', prix: '.item-price', info: '.item-meta', plus: '.item-add', epuise: '.item-out', coche: '.item-check' }, box = {};
        for (const [t, s] of Object.entries(el)) { const e = c.querySelector(s); if (e && R(e).width) { box[t] = R(e); if (box[t].left < k.left - 1 || box[t].right > k.right + 1 || box[t].top < k.top - 1 || box[t].bottom > k.bottom + 1) bad.push(n + ' : ' + t + ' dépasse'); } }
        const m = c.querySelector('.item-media'); if (Math.round(R(m).height) !== 40) bad.push(n + ' : bandeau ' + R(m).height);
        const ks = Object.keys(box); ks.forEach((x, i) => ks.slice(i + 1).forEach((y) => { if (hit(box[x], box[y])) bad.push(n + ' : ' + x + ' / ' + y); }));
        const me = c.querySelector('.item-meta'); if (me && (me.scrollWidth > me.clientWidth + 1 || me.scrollHeight > 41)) bad.push(n + ' : info coupée');
      });
      const h = cards.map((c) => R(c).height);
      return { n: cards.length, bad, max: Math.round(Math.max(...h)), slim: g.classList.contains('slim') };
    }, sel);
    const ok = (nom, r, max = 170) => check(nom + ' : bandeau fin, rien ne dépasse ni ne se touche (' + r.n + ' cartes, ' + r.max + ' px au plus)', r.slim && r.n > 0 && !r.bad.length && r.max <= max, r);
    const pin = (p) => p.evaluate(() => { [...'1111'].forEach((d) => document.querySelector('#keypad [data-k="' + d + '"]').click()); });
    const open = async (url, vp, theme) => { const c = await b.newContext({ viewport: vp }); if (theme) await c.addInitScript((t) => { localStorage.setItem('theme', t); document.addEventListener('DOMContentLoaded', () => document.documentElement.setAttribute('data-theme', t)); }, theme); const p = await c.newPage(); p.on('pageerror', (e) => errs.push(url + ' ' + e.message)); await p.goto(U + url + '?salon=test'); await p.waitForTimeout(1200); return p; };

    console.log('\n[1] Caisse');
    for (const [w, h, th] of [[1210, 860, 'dark'], [1024, 768, 'light'], [390, 800, 'light']]) {
      const p = await open('/caisse.html', { width: w, height: h }, th); await pin(p); await p.waitForTimeout(2500); await p.evaluate(() => doSwitchCaisseTab('caisse')); await p.waitForTimeout(700);
      for (const [t, id] of [['Prestations', '#cat-tabs [data-cat=services]'], ['Suppléments', '#cat-tabs [data-cat=extras]'], ['Produits', '#cat-tabs [data-cat=products]']]) {
        await p.click(id); await p.waitForTimeout(400); ok(w + ' px, ' + t, await look(p, '#item-grid'));
        if (SHOT && w > 1000) await p.screenshot({ path: SHOT + '/slim-' + w + '-' + t.slice(0, 4) + '.png' });
      }
      check(w + ' px : photo en vignette de 32 px, « Plus que » / stock et « Épuisé » présents', await p.evaluate(() => { const c = document.querySelector('[data-id="t214-p1"]'), s = getComputedStyle(c.querySelector('.item-media'), '::before'); return s.width === '32px' && /svg/.test(s.backgroundImage) && /2/.test(c.querySelector('.item-meta').textContent) && /Épuisé/i.test(document.querySelector('[data-id="t214-p2"]').textContent); }));
      if (w === 1210) {
        await p.click('#cat-tabs [data-cat=services]'); await p.waitForTimeout(300);
        const seen = await p.evaluate(() => { const g = document.querySelector('#item-grid').getBoundingClientRect(); return [...document.querySelectorAll('#item-grid .item-card')].filter((c) => c.getBoundingClientRect().bottom <= g.bottom + 1).length; });
        check('au moins 14 prestations entières visibles sans défiler (' + seen + ')', seen >= 14, seen);
        await p.click('#item-grid [data-id="t214-s1"]'); await p.waitForTimeout(300); check('un toucher ajoute toujours au ticket', await p.evaluate(() => ticket.some((l) => l.item_id === 't214-s1')));
      }
      await p.context().close();
    }

    console.log('\n[2] Fenêtres « Modifier la prestation » et « Ajouter un RDV »');
    for (const [nom, url, w] of [['page Agenda', '/agenda.html', 1200], ['caisse', '/caisse.html', 820], ['Mon poste', '/poste.html', 1200], ['Mon poste téléphone', '/poste.html', 390], ['dashboard', '/dashboard.html', 1280]]) {
      const p = await open(url, { width: w, height: 850 }, 'dark'), dash = url === '/dashboard.html';
      if (dash) { await p.fill('#pw', 'adminpw'); await p.evaluate(() => doLogin()); } else await pin(p);
      await p.waitForTimeout(2600);
      await p.evaluate(async (day) => {
        const call = typeof barberApi === 'function' ? barberApi : api, a = (await call('/api/appointments?from=' + day + '&to=' + day + '&all=1')).items.find((x) => x.id === 't214-a');
        const cat = typeof catalog !== 'undefined' && catalog.services && catalog.services.length ? catalog : { services, extras, products };
        openApptServicesEditor(a, { call, services: cat.services, extras: cat.extras, products: cat.products, barbers: typeof allBarbers !== 'undefined' && allBarbers ? allBarbers : barbers });
      }, D); await p.waitForTimeout(500);
      for (const [t, g] of [['prestations', '#ase-service-grid'], ['suppléments', '#ase-extras-grid'], ['produits', '#ase-products-grid']]) ok(nom + ', modifier, ' + t, await look(p, g));
      check(nom + ' : supplément retiré, « plus proposé » lisible', /plus proposé/.test(await p.innerText('#ase-extras-grid [data-id="t214-e3"] .item-meta')));
      if (SHOT) await p.screenshot({ path: SHOT + '/slim-modif-' + nom.replace(/ /g, '') + '.png' });
      await p.click('#ase-service-grid [data-id="t214-s2"]'); check(nom + ' : choisir une prestation la coche', await p.isVisible('#ase-service-grid [data-id="t214-s2"] .item-check') && !(await look(p, '#ase-service-grid')).bad.length);
      check(nom + ' : la grille « Ajouter un RDV » a le même format', await p.evaluate(async (u) => { const t = await (await fetch(u)).text(); return !/item-grid compact"/.test(t) && (t.match(/item-grid compact slim"/g) || []).length === 3; }, url));
      await p.context().close();
    }

    console.log('\n[3] Clients : rien ne change');
    for (const url of ['/kiosk.html', '/rdv.html', '/compte.html']) { const t = await (await fetch(U + url)).text(); check(url + ' : grandes cartes', !/class="item-grid[^"]*slim/.test(t)); }
    const p = await open('/rdv.html', { width: 1200, height: 850 }); const big = await p.evaluate(() => { const g = document.getElementById('svc-grid'); vitrineRender({ kind: 'services', gridId: 'svc-grid', items: [{ id: 'x', name: 'Coupe', duration_min: 30, price_cents: 2000 }], chosen: [], onclick: '' }); let e = g; while (e && e !== document.body) { if (getComputedStyle(e).display === 'none') e.style.setProperty('display', 'block', 'important'); e = e.parentElement; } return g.querySelector('.item-media').getBoundingClientRect().height; });
    check('réservation en ligne : bandeau toujours à 84 px', big === 84, big);
    check('aucune erreur JavaScript', !errs.length, errs);
  } catch (e) { check('déroulé sans exception', false, e.stack); }
  finally { if (b) await b.close(); clean(); }
  console.log(`\n${pass} OK, ${fail} ECHEC`); process.exit(fail ? 1 : 0);
})();

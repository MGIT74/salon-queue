/**
 * Carte cadeau en crédit, pop-up de la caisse (bouton « Carte cadeau » du ticket).
 *   GiftCard.sell(ligneActuelle, existing)  -> Promise({ cents, name, phone, email, topUp } ou null) : ticket vide, on vend une carte
 *   GiftCard.pay({ total, linked, check })  -> Promise({ code, cents, method, name } ou null)  : ticket rempli, on paie avec
 *   GiftCard.balance({ code, check, send }) -> Promise('sell' ou null) : juste voir ce qu'il reste
 * Le solde vient toujours du serveur (check), qui le revérifie au moment de la vente. Montants en centimes entiers.
 */
var GiftCard = (function () {
  var AMOUNTS = [2000, 5000, 10000], MIN = 100, MAX = 100000;
  var X = '<svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  var openOne = null;

  function open(onKey) {
    if (openOne) return null;
    var o = document.createElement('div');
    o.className = 'modal-overlay on cc-overlay';
    o.innerHTML = '<div class="cc-box gc-box" role="dialog" aria-modal="true" aria-label="Carte cadeau"></div>';
    document.body.appendChild(o);
    // Rien de ce qui est tapé ou scanné ici ne part vers la douchette de la caisse.
    var key = function (e) {
      if (e.key === 'Tab') return;
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); onKey('close'); }
      else if (e.key === 'Enter' && document.activeElement && document.activeElement.tagName === 'INPUT') { e.preventDefault(); onKey('enter'); }
      // Douchette ou clavier sans avoir touché le champ : le code va quand même dedans.
      else if (!o.contains(document.activeElement) || document.activeElement.tagName !== 'INPUT') { var c = o.querySelector('#gc-code'); if (c && e.key.length === 1 && e.key !== ' ') c.focus(); else if (e.key.length === 1 && e.key !== ' ') e.preventDefault(); }
    };
    document.addEventListener('keydown', key, true);
    openOne = { box: o.firstChild, close: function () { document.removeEventListener('keydown', key, true); o.remove(); openOne = null; } };
    return openOne;
  }
  function head(t) { return '<div class="cc-head"><h2>' + t + '</h2><button type="button" class="cc-x" data-act="close" aria-label="Fermer">' + X + '</button></div>'; }
  function cents(txt) {
    var t = String(txt || '').replace(/\s/g, '').replace('€', '').replace(',', '.');
    return /^\d+(\.\d{1,2})?$/.test(t) ? Math.round(parseFloat(t) * 100) : 0;
  }
  function field(id, label, type, value, mode) {
    return '<label class="gc-f' + (id === 'gc-email' ? ' wide' : '') + '">' + label + '<input id="' + id + '" type="' + type + '" value="' + esc(value || '') + '" autocomplete="off"' + (mode ? ' inputmode="' + mode + '"' : '') + '></label>';
  }

  function sell(cur, existing) {
    return new Promise(function (resolve) {
      cur = cur || {};
      var busy = false, asked = null, v = cur.cents || 5000, custom = AMOUNTS.indexOf(v) === -1;
      var w = open(function (k) { act(k === 'enter' ? 'ok' : k); });
      if (!w) return resolve(null);
      w.box.innerHTML = head('Vendre une carte cadeau') + (cur.cents ? '' : tabs(0)) +
        '<div class="gc-amounts">' + AMOUNTS.map(function (a) { return '<button type="button" data-a="' + a + '">' + eur(a).replace(',00', '') + '</button>'; }).join('') +
          '<input id="gc-other" type="text" inputmode="decimal" placeholder="Autre" aria-label="Autre montant" autocomplete="off" value="' + (custom ? (v / 100).toString().replace('.', ',') : '') + '"></div>' +
        '<div class="gc-fields">' + field('gc-name', 'Nom du bénéficiaire', 'text', cur.name) + field('gc-phone', 'Téléphone', 'tel', cur.phone, 'tel') + field('gc-email', 'Email, pour recevoir le code', 'email', cur.email, 'email') + '</div>' +
        '<div class="gc-err" role="alert"></div><button type="button" class="cc-go" data-act="ok"></button>';
      var $ = function (s) { return w.box.querySelector(s); };
      function amount() { var t = $('#gc-other').value.trim(); return t ? cents(t) : custom ? 0 : v; }
      function paint() {
        var a = amount(), t = $('#gc-other').value.trim();
        w.box.querySelectorAll('[data-a]').forEach(function (b) { b.setAttribute('aria-pressed', String(!t && !custom && Number(b.dataset.a) === v)); });
        $('#gc-other').classList.toggle('on', !!t);
        $('.cc-go').disabled = !a; $('.cc-go').textContent = a ? 'Ajouter au ticket : ' + eur(a) : 'Choisissez un montant';
      }
      function act(k) {
        if (k === 'close') { w.close(); resolve(null); return; }
        if (k === 'balance') { w.close(); resolve({ balance: true }); return; }
        if (k === 'sell') return;
        if (asked) { if (k === 'add' || k === 'new') { asked.topUp = k === 'add'; w.close(); resolve(asked); } return; }
        var a = amount(), c = { name: $('#gc-name').value.trim(), phone: $('#gc-phone').value.trim(), email: $('#gc-email').value.trim() };
        var err = a < MIN || a > MAX ? 'Le montant doit être entre ' + eur(MIN) + ' et ' + eur(MAX) + '.' : contactProblem(c, { emailRequired: true, phoneRequired: true });
        if (err) { $('.gc-err').textContent = err; return; }
        var out = { cents: a, name: c.name, phone: c.phone, email: c.email, topUp: false };
        if (!existing) { w.close(); resolve(out); return; }
        if (busy) return; busy = true; $('.cc-go').disabled = true;
        // Il a déjà une carte (même email) : on propose d'ajouter dessus. Lecture impossible : vente normale, nouvelle carte.
        existing({ email: c.email, name: c.name, amount_cents: a }).then(function (r) { return r.card; }, function () { return null; }).then(function (card) {
          if (openOne !== w) return;
          if (!card) { w.close(); resolve(out); return; }
          asked = out;
          w.box.innerHTML = head('Il a déjà une carte') + '<div class="gc-has"><b>' + esc(card.recipient_name) + '</b><span>' + esc(c.email) + '</span></div>' +
            '<button type="button" class="cc-go" data-act="add">Ajouter ' + eur(a) + ' sur sa carte</button><button type="button" class="cc-go gc-soft" data-act="new">Créer une nouvelle carte</button>';
        });
      }
      w.box.addEventListener('click', function (e) {
        var b = e.target.closest('button'); if (!b) return;
        if (b.dataset.a) { v = Number(b.dataset.a); custom = false; $('#gc-other').value = ''; paint(); } else act(b.dataset.act);
      });
      w.box.addEventListener('input', function (e) { if (e.target.id === 'gc-other') { custom = false; paint(); } $('.gc-err').textContent = ''; });
      paint();
    });
  }

  function tabs(i) {
    return '<div class="gc-tabs">' + [['sell', 'Vendre'], ['balance', 'Voir le solde']].map(function (t, k) { return '<button type="button" data-act="' + t[0] + '" aria-pressed="' + (k === i) + '">' + t[1] + '</button>'; }).join('') + '</div>';
  }
  /** Champ du code : tapé, scanné à la douchette, ou lu par la caméra d'une tablette / d'un téléphone. */
  function codeField() {
    var cam = window.BarcodeScanner && navigator.mediaDevices && window.matchMedia('(pointer: coarse)').matches;
    return '<label class="gc-f">Tapez le code ou scannez-le<input id="gc-code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="24" placeholder="XXXX XXXX"></label>' +
      (cam ? '<button type="button" class="cc-go gc-soft" data-act="cam">Scanner avec la caméra</button>' : '');
  }
  function camera(w, cb) {
    BarcodeScanner.open({ title: 'Carte cadeau', tip: 'Visez le QR code ou le code-barres de la carte', square: true, onCode: function (c) { var i = w.box.querySelector('#gc-code'); if (openOne === w && i) { i.value = c; cb(); } } });
  }
  function typed(w) { return w.box.querySelector('#gc-code').value.toUpperCase().replace(/[^A-Z0-9]/g, ''); }

  /**
   * Voir le solde sans rien vendre. o.code : code déjà scanné ; o.check(code) ; o.send(email) : envoie le code au client.
   * Promise('sell') si on passe sur « Vendre », sinon null.
   */
  function balance(o) {
    return new Promise(function (resolve) {
      var busy = false, view = '';
      var w = open(function (k) { if (k === 'close') done(null); else if (view === 'code') find(); else if (view === 'lost') send(); });
      if (!w) return resolve(null);
      var $ = function (s) { return w.box.querySelector(s); };
      function done(v) { w.close(); resolve(v); }
      function draw(v, html) { view = v; w.box.innerHTML = head('Carte cadeau') + tabs(1) + html; }
      function code(err) {
        draw('code', codeField() + '<div class="gc-err" role="alert">' + esc(err || '') + '</div><button type="button" class="cc-go" data-act="find">Voir le solde</button><button type="button" class="gc-link" data-act="lost">Le client n\'a pas son code</button>');
        $('#gc-code').focus();
      }
      function find() { var t = typed(w); if (t.length < 4) { $('.gc-err').textContent = 'Entrez le code de la carte'; return; } load(t); }
      function load(t) {
        if (busy) return; busy = true;
        o.check(t).then(function (r) { busy = false; if (openOne === w) show(r.card); }).catch(function (e) { busy = false; if (openOne === w) { code(e.message); } });
      }
      function show(c) {
        draw('card', '<div class="gc-bal"><span>Il reste à ' + esc(c.recipient_name) + '</span><strong>' + eur(c.balance_cents) + '</strong>' + (c.held_cents > 0 ? '<small>dont ' + eur(c.held_cents) + ' mis de côté pour un rendez-vous</small>' : '') + '</div>' +
          '<div class="gc-rows">' + (c.moves || []).map(function (m) {
            var plus = m.amount_cents > 0, t = m.kind === 'load' && m.label !== 'Crédit ajouté' ? 'Achat de la carte' : m.label || 'Utilisation';
            return '<div class="gc-move"><span><b>' + esc(t) + '</b><small>' + new Date(m.at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }) + '</small></span><b class="' + (plus ? 'plus' : '') + '">' + (plus ? '+' : '−') + eur(Math.abs(m.amount_cents)) + '</b></div>';
          }).join('') + '</div><button type="button" class="cc-go" data-act="close">Fermer</button>');
      }
      function lost() {
        draw('lost', field('gc-email', 'Email du client', 'email', '', 'email') + '<div class="gc-err" role="alert"></div><button type="button" class="cc-go" data-act="send">Lui envoyer son code et son solde</button><button type="button" class="gc-link" data-act="code">Il a son code</button>');
        $('#gc-email').focus();
      }
      function send() {
        var m = $('#gc-email').value.trim();
        if (!/^\S+@\S+\.\S+$/.test(m)) { $('.gc-err').textContent = 'Entrez une adresse email valide.'; return; }
        if (busy) return; busy = true; $('.cc-go').disabled = true;
        o.send(m).then(function () { busy = false; if (openOne === w) draw('sent', '<p class="gc-sent">Si une carte existe à cette adresse, le client va recevoir son code et son solde.</p><button type="button" class="cc-go" data-act="code">Entrer son code</button>'); })
          .catch(function (e) { busy = false; if (openOne === w) { $('.gc-err').textContent = e.message; $('.cc-go').disabled = false; } });
      }
      w.box.addEventListener('click', function (e) {
        var b = e.target.closest('[data-act]'); if (!b) return; var a = b.dataset.act;
        if (a === 'close') done(null); else if (a === 'sell') done('sell'); else if (busy) return;
        else if (a === 'balance' || a === 'code') code(); else if (a === 'find') find(); else if (a === 'lost') lost(); else if (a === 'send') send(); else if (a === 'cam') camera(w, find);
      });
      code(); if (o.code) { $('#gc-code').value = o.code; load(o.code); }
    });
  }

  function pay(o) {
    return new Promise(function (resolve) {
      var card = null, code = null, busy = false;
      var w = open(function (k) { if (k === 'close') done(null); else if (!card) find(); });
      if (!w) return resolve(null);
      var $ = function (s) { return w.box.querySelector(s); };
      function done(v) { w.close(); resolve(v); }
      function askCode(err) {
        card = null;
        w.box.innerHTML = head('Payer avec une carte cadeau') + codeField() +
          '<div class="gc-err" role="alert">' + esc(err || '') + '</div><button type="button" class="cc-go" data-act="find">Voir le solde</button>';
        $('#gc-code').focus();
      }
      function find() {
        var t = typed(w);
        if (t.length < 4) { $('.gc-err').textContent = 'Entrez le code de la carte'; return; }
        load({ code: t });
      }
      function load(q) {
        if (busy) return; busy = true;
        if ($('.cc-go')) $('.cc-go').disabled = true;
        o.check(q).then(function (r) { busy = false; if (openOne !== w) return; code = q.code || null; card = r.card; show(); })
          .catch(function (e) { busy = false; if (openOne !== w) return; if (q.code && $('#gc-code')) { $('.gc-err').textContent = e.message; $('.cc-go').disabled = false; } else askCode(e.message); });
      }
      function row(l, c) { return '<div class="cc-line"><span>' + l + '</span><b>' + eur(c) + '</b></div>'; }
      function show() {
        var have = card.available_cents, take = Math.min(have, o.total), rest = o.total - take;
        w.box.innerHTML = head('Carte cadeau de ' + esc(card.recipient_name)) +
          '<div class="gc-bal"><span>Solde</span><strong>' + eur(have) + '</strong>' + (card.balance_cents > have ? '<small>' + eur(card.balance_cents - have) + ' de plus sont mis de côté pour un autre rendez-vous.</small>' : '') + '</div>' +
          '<div class="gc-rows">' + row('Ticket', o.total) + row('Pris sur la carte', take) + row('Il restera sur la carte', card.balance_cents - take) + '</div>' +
          (!take ? '<div class="gc-err">Il ne reste plus de crédit à utiliser sur cette carte.</div><button type="button" class="cc-go gc-soft" data-act="other">Utiliser une autre carte</button>'
            : !rest ? '<button type="button" class="cc-go" data-pay="cadeau">Payer ' + eur(take) + ' avec la carte</button>'
            : '<div class="gc-rest"><span>Le client complète</span><b>' + eur(rest) + '</b></div><div class="gc-two"><button type="button" class="cc-go" data-pay="especes">Espèces</button><button type="button" class="cc-go" data-pay="cb">CB</button></div>');
      }
      w.box.addEventListener('click', function (e) {
        var b = e.target.closest('button'); if (!b || busy) return;
        if (b.dataset.pay) { b.disabled = true; done({ code: code, cents: Math.min(card.available_cents, o.total), method: b.dataset.pay, name: card.recipient_name }); }
        else if (b.dataset.act === 'close') done(null);
        else if (b.dataset.act === 'find') find();
        else if (b.dataset.act === 'cam') camera(w, find);
        else if (b.dataset.act === 'other') askCode();
      });
      if (o.linked) { w.box.innerHTML = head('Payer avec une carte cadeau') + '<p class="gc-wait">Lecture de la carte…</p>'; load({ linked: true }); } else { askCode(); if (o.code) { $('#gc-code').value = o.code; find(); } }
    });
  }

  /** Part payée par la carte, répartie sur les lignes du reçu dans l'ordre (comme le serveur) : ajoute gift_cents à chaque ligne. */
  function split(lines, total) {
    var left = total;
    return lines.map(function (l) { var g = Math.min(left, l.unit_price_cents * l.quantity); left -= g; return Object.assign({}, l, { gift_cents: g }); });
  }
  /** Lignes d'une vente relue (historique) : le prix unitaire redevient le vrai prix, la part de la carte reste dans gift_cents. */
  function restore(lines) {
    return lines.map(function (l) { return Number(l.gift_cents) > 0 ? Object.assign({}, l, { unit_price_cents: l.unit_price_cents + l.gift_cents / l.quantity }) : l; });
  }

  /** Code-barres du bon (« 1 » = barre) dessiné pour l'écran. */
  function barcode(bars) {
    var x = 0, d = '';
    (bars.match(/1+|0+/g) || []).forEach(function (r) { if (r[0] === '1') d += 'M' + x + ' 0h' + r.length + 'v40h-' + r.length + 'z'; x += r.length; });
    return '<svg class="rgift-bars" role="img" aria-label="Code-barres de la carte cadeau" viewBox="0 0 ' + x + ' 40" preserveAspectRatio="none" shape-rendering="crispEdges"><path d="' + d + '" fill="#000"/></svg>';
  }

  return { sell: sell, balance: balance, barcode: barcode, pay: pay, split: split, restore: restore };
})();

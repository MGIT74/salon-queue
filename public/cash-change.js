/**
 * Paiement en espèces : ce que le client donne, ce qu'il faut lui rendre (caisse).
 *   CashChange.ask(aPayer)            -> Promise(centimes reçus, ou null si on ferme)
 *   CashChange.give(aPayer, recu)     -> Promise, résolue quand le coiffeur touche « C'est rendu »
 * Tous les montants sont en centimes entiers : aucun arrondi. La répartition en billets et pièces est une proposition.
 */
var CashChange = (function () {
  // billets et pièces proposés à l'écran ; small : centimes, seulement pour le calcul du rendu (le client en donne : « Clavier »)
  var MONEY = {
    EUR: { notes: [10000, 5000, 2000, 1000, 500], coins: [200, 100], small: [50, 20, 10, 5, 2, 1] },
    CHF: { notes: [20000, 10000, 5000, 2000, 1000], coins: [500, 200, 100], small: [50, 20, 10, 5] }
  };
  var COLORS = { 20000: '#7a4b2a', 10000: '#2f7a4d', 5000: '#b8601a', 2000: '#2b63b8', 1000: '#b03a3a', 500: '#5d6673' };
  var CHF_COLORS = { 20000: '#7a4b2a', 10000: '#2b63b8', 5000: '#2f7a4d', 2000: '#b03a3a', 1000: '#a06a00' };
  function cur() { return typeof CURRENCY !== 'undefined' && CURRENCY === 'CHF' ? 'CHF' : 'EUR'; }
  function isNote(v) { return MONEY[cur()].notes.indexOf(v) !== -1; }
  function color(v) { return isNote(v) ? (cur() === 'CHF' ? CHF_COLORS : COLORS)[v] : '#86691b'; }
  function name(v) { return v >= 100 ? (v / 100) + (cur() === 'CHF' ? ' CHF' : ' €') : v + ' c'; }

  /** Le moins de billets et de pièces possible : [[valeur, nombre], ...]. */
  function parts(cents) {
    var m = MONEY[cur()], out = [];
    m.notes.concat(m.coins, m.small).forEach(function (v) { var n = Math.floor(cents / v); if (n) { out.push([v, n]); cents -= n * v; } });
    return out;
  }
  function partLabel(p) { return p[1] + ' ' + (isNote(p[0]) ? 'billet' : 'pièce') + (p[1] > 1 ? 's' : '') + ' de ' + name(p[0]); }

  function overlay(html, label) {
    var o = document.createElement('div');
    o.className = 'modal-overlay on cc-overlay';
    o.innerHTML = '<div class="cc-box" role="dialog" aria-modal="true" aria-label="' + label + '">' + html + '</div>';
    document.body.appendChild(o);
    return o;
  }

  var X = '<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  var asking = false;

  function ask(due) {
    if (asking) return Promise.resolve(null);
    asking = true;
    return new Promise(function (resolve) {
      var m = MONEY[cur()], S = { keys: false, count: {}, typed: '', exact: false };
      var o = overlay(
        '<div class="cc-head"><h2>Paiement en espèces</h2><button type="button" class="cc-x" aria-label="Fermer">' + X + '</button></div>' +
        '<div class="cc-cols"><div class="cc-in">' +
          '<div class="cc-row"><b>Le client donne</b><div class="cc-seg"><button type="button" data-mode="cash">Billets et pièces</button><button type="button" data-mode="keys">Clavier</button></div></div>' +
          '<div class="cc-cash"><div class="cc-notes">' + m.notes.map(function (v) { return '<button type="button" data-v="' + v + '" aria-label="Billet de ' + name(v) + '" style="background:' + color(v) + '">' + name(v) + '<i></i></button>'; }).join('') +
            '<button type="button" class="cc-exact">Compte juste</button></div>' +
            '<div class="cc-coins">' + m.coins.map(function (v) { return '<button type="button" data-v="' + v + '" aria-label="Pièce de ' + name(v) + '">' + name(v) + '<i></i></button>'; }).join('') + '</div>' +
            '<p class="cc-help">Touchez les billets et les pièces que le client vous tend. Ils s\'additionnent. Des centimes ? Passez par « Clavier ».</p></div>' +
          '<div class="cc-keys">' + ['1', '2', '3', '4', '5', '6', '7', '8', '9', ',', '0', 'del'].map(function (k) { return '<button type="button" data-k="' + k + '"' + (k === 'del' ? ' aria-label="Effacer le dernier chiffre"' : '') + '>' + (k === 'del' ? '⌫' : k) + '</button>'; }).join('') + '</div>' +
          '<button type="button" class="cc-clear">Effacer</button>' +
        '</div><div class="cc-out">' +
          '<div class="cc-line"><span>À payer</span><b>' + eur(due) + '</b></div><div class="cc-line"><span>Reçu</span><b class="cc-got"></b></div>' +
          '<div class="cc-res" aria-live="polite"><span></span><strong></strong></div><div class="cc-parts"></div>' +
          '<button type="button" class="cc-go"></button></div></div>', 'Paiement en espèces');
      var $ = function (s) { return o.querySelector(s); };
      function received() {
        if (S.keys) return S.typed ? Math.round(parseFloat(S.typed.replace(',', '.')) * 100) || 0 : 0;
        if (S.exact) return due;
        return Object.keys(S.count).reduce(function (t, v) { return t + Number(v) * S.count[v]; }, 0);
      }
      function paint() {
        var got = received(), diff = got - due, short = diff < 0;
        o.querySelectorAll('[data-mode]').forEach(function (b) { b.setAttribute('aria-pressed', String((b.dataset.mode === 'keys') === S.keys)); });
        $('.cc-cash').style.display = S.keys ? 'none' : ''; $('.cc-keys').style.display = S.keys ? '' : 'none';
        o.querySelectorAll('[data-v]').forEach(function (b) { var n = S.exact ? 0 : S.count[b.dataset.v] || 0; b.querySelector('i').textContent = n ? '× ' + n : ''; });
        $('.cc-exact').setAttribute('aria-pressed', String(S.exact));
        $('.cc-got').textContent = eur(got);
        $('.cc-res').className = 'cc-res' + (short ? ' short' : '');
        $('.cc-res span').textContent = short ? 'Il manque' : 'À rendre'; $('.cc-res strong').textContent = eur(Math.abs(diff));
        $('.cc-parts').innerHTML = diff > 0 ? parts(diff).map(function (p) { return '<div><em class="' + (isNote(p[0]) ? 'note' : 'coin') + '" style="background:' + color(p[0]) + '">' + name(p[0]) + '</em>' + partLabel(p) + '</div>'; }).join('') : '';
        var go = $('.cc-go'); go.disabled = short; go.textContent = diff > 0 ? 'Encaisser et rendre ' + eur(diff) : 'Encaisser';
      }
      function close(v) { if (!asking) return; asking = false; document.removeEventListener('keydown', onKey, true); o.remove(); resolve(v); }
      function key(k) {
        if (k === 'del') S.typed = S.typed.slice(0, -1);
        else if (k === ',') { if (S.typed.indexOf(',') === -1) S.typed = (S.typed || '0') + ','; }
        else if (!/,\d\d$/.test(S.typed) && S.typed.replace(/,.*/, '').length < (S.typed.indexOf(',') === -1 ? 4 : 5)) S.typed = S.typed === '0' ? k : S.typed + k;
      }
      // Clavier physique : chiffres, virgule, retour arrière, Échap. Rien ne part vers la douchette pendant ce temps.
      // Entrée ne valide jamais : une douchette en envoie une après chaque code.
      function onKey(e) {
        if (e.key === 'Tab') return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); return; }
        var onButton = (e.key === 'Enter' || e.key === ' ') && o.contains(document.activeElement) && document.activeElement.tagName === 'BUTTON';
        if (onButton && e.key === ' ') return;
        e.stopPropagation(); e.preventDefault();
        if (!S.keys) return;
        var k = e.key === '.' ? ',' : e.key === 'Backspace' ? 'del' : e.key;
        if (/^(\d|,|del)$/.test(k)) { key(k); paint(); }
      }
      o.addEventListener('click', function (e) {
        var b = e.target.closest('button'); if (!b) return;
        if (b.dataset.v) { if (S.exact) { S.exact = false; S.count = {}; } S.count[b.dataset.v] = (S.count[b.dataset.v] || 0) + 1; }
        else if (b.dataset.k) key(b.dataset.k);
        else if (b.dataset.mode) S.keys = b.dataset.mode === 'keys';
        else if (b.classList.contains('cc-exact')) { S.exact = true; S.count = {}; }
        else if (b.classList.contains('cc-clear')) { S.exact = false; S.count = {}; S.typed = ''; }
        else if (b.classList.contains('cc-x')) { close(null); return; }
        else if (b.classList.contains('cc-go')) { if (received() >= due) close(received()); return; }
        paint();
      });
      document.addEventListener('keydown', onKey, true);
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      paint();
    });
  }

  function give(due, received) {
    var diff = received - due;
    if (!(diff > 0)) return Promise.resolve();
    return new Promise(function (resolve) {
      var o = overlay('<div class="cc-give"><div class="cc-ok">✓ Encaissé</div><h2>Rendez au client</h2><strong>' + eur(diff) + '</strong><div class="cc-big">' +
        parts(diff).map(function (p) { return '<div class="' + (isNote(p[0]) ? 'note' : 'coin') + '" style="background:' + color(p[0]) + '"><b>' + (p[1] > 1 ? p[1] + ' × ' : '') + name(p[0]) + '</b>' + partLabel(p) + '</div>'; }).join('') +
        '</div><p>' + eur(due) + ' à payer · ' + eur(received) + ' reçus</p><button type="button" class="cc-go cc-done">C\'est rendu</button></div>', 'Monnaie à rendre');
      o.querySelector('.cc-done').onclick = function () { o.remove(); resolve(); };
    });
  }

  return { ask: ask, give: give, parts: parts };
})();

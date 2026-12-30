/**
 * Paiement en espèces : ce que le client donne, ce qu'il faut lui rendre (caisse).
 *   CashChange.ask(aPayer)            -> Promise(centimes reçus, ou null si on ferme)
 * Une seule étape : le montant à rendre est ensuite rappelé en haut du reçu, sans rien à valider.
 * Tous les montants sont en centimes entiers : aucun arrondi. La répartition en billets et pièces est une proposition.
 */
var CashChange = (function () {
  // billets et pièces proposés à l'écran ; small : centimes, seulement pour le calcul du rendu (le client en donne : « Taper le montant »)
  var MONEY = {
    EUR: { notes: [10000, 5000, 2000, 1000, 500], coins: [200, 100], small: [50, 20, 10, 5, 2, 1] },
    CHF: { notes: [20000, 10000, 5000, 2000, 1000], coins: [500, 200, 100], small: [50, 20, 10, 5] }
  };
  function cur() { return typeof CURRENCY !== 'undefined' && CURRENCY === 'CHF' ? 'CHF' : 'EUR'; }
  function isNote(v) { return MONEY[cur()].notes.indexOf(v) !== -1; }
  function name(v) { return v >= 100 ? (v / 100) + (cur() === 'CHF' ? ' CHF' : ' €') : v + ' c'; }

  /** Le moins de billets et de pièces possible : [[valeur, nombre], ...]. */
  function parts(cents) {
    var m = MONEY[cur()], out = [];
    m.notes.concat(m.coins, m.small).forEach(function (v) { var n = Math.floor(cents / v); if (n) { out.push([v, n]); cents -= n * v; } });
    return out;
  }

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
        '<div class="cc-head"><h2>Le client donne</h2><button type="button" class="cc-x" aria-label="Fermer">' + X + '</button></div>' +
        '<div class="cc-cols"><div class="cc-in">' +
          '<div class="cc-cash">' + m.notes.concat(m.coins).map(function (v) { return '<button type="button" data-v="' + v + '" aria-label="' + (isNote(v) ? 'Billet' : 'Pièce') + ' de ' + name(v) + '">' + name(v) + '<i></i></button>'; }).join('') +
            '<button type="button" class="cc-exact">Compte juste</button></div>' +
          '<div class="cc-keys">' + ['1', '2', '3', '4', '5', '6', '7', '8', '9', ',', '0', 'del'].map(function (k) { return '<button type="button" data-k="' + k + '"' + (k === 'del' ? ' aria-label="Effacer le dernier chiffre"' : '') + '>' + (k === 'del' ? '⌫' : k) + '</button>'; }).join('') + '</div>' +
          '<div class="cc-links"><button type="button" class="cc-swap"></button><button type="button" class="cc-clear">Effacer</button></div>' +
        '</div><div class="cc-out">' +
          '<div class="cc-line"><span>À payer</span><b>' + eur(due) + '</b></div><div class="cc-line"><span>Reçu</span><b class="cc-got"></b></div>' +
          '<div class="cc-res" aria-live="polite"><span></span><strong></strong></div><div class="cc-parts"></div>' +
          '<button type="button" class="cc-go">Encaisser</button></div></div>', 'Paiement en espèces');
      var $ = function (s) { return o.querySelector(s); };
      function received() {
        if (S.keys) return S.typed ? Math.round(parseFloat(S.typed.replace(',', '.')) * 100) || 0 : 0;
        if (S.exact) return due;
        return Object.keys(S.count).reduce(function (t, v) { return t + Number(v) * S.count[v]; }, 0);
      }
      function paint() {
        var got = received(), diff = got - due, short = diff < 0;
        $('.cc-swap').textContent = S.keys ? 'Billets et pièces' : 'Taper le montant';
        $('.cc-cash').style.display = S.keys ? 'none' : ''; $('.cc-keys').style.display = S.keys ? '' : 'none';
        o.querySelectorAll('[data-v]').forEach(function (b) { var n = S.exact ? 0 : S.count[b.dataset.v] || 0; b.querySelector('i').textContent = n ? '× ' + n : ''; b.classList.toggle('on', n > 0); });
        $('.cc-exact').setAttribute('aria-pressed', String(S.exact));
        $('.cc-got').textContent = eur(got);
        $('.cc-res').className = 'cc-res' + (short ? ' short' : '');
        $('.cc-res span').textContent = short ? 'Il manque' : 'À rendre'; $('.cc-res strong').textContent = eur(Math.abs(diff));
        $('.cc-parts').textContent = diff > 0 ? parts(diff).map(function (p) { return (p[1] + ' × ' + name(p[0])).replace(/ /g, '\u00a0'); }).join(' + ') : '';
        $('.cc-go').disabled = short;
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
        else if (b.classList.contains('cc-swap')) S.keys = !S.keys;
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

  return { ask: ask, parts: parts };
})();

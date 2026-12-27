/**
 * Marketing › Carte sur téléphone (dashboard) : design de la carte Google Wallet et Apple Wallet du salon ouvert.
 * Couleur, bandeau (uni, rayures, rayons ou image), nom ; le logo vient de Réglages. Aperçu en direct, puis Publier.
 * Les images envoyées au serveur (logo, bandeau 1032 x 336, et leurs versions iPhone) sont dessinées ici, dans le navigateur.
 */
(function () {
  // nom, fond de la carte, texte, couleur du bandeau
  var COLORS = [['Noir', '#141414', '#ffffff', '#ffd21f'], ['Jaune', '#ffd21f', '#17171a', '#141414'], ['Bleu nuit', '#14284b', '#ffffff', '#e9eefb'],
    ['Bordeaux', '#5c1622', '#ffffff', '#f3d9c9'], ['Blanc', '#ffffff', '#17171a', '#17171a']];
  var BANDS = [['plain', 'Uni'], ['stripes', 'Rayures'], ['rays', 'Rayons'], ['image', 'Image']];
  var W = 1032, H = 336, S = null, seq = 0;

  function col() { return COLORS.filter(function (c) { return c[1] === S.color; })[0] || COLORS[0]; }
  function load(src) {
    return new Promise(function (ok, ko) { var i = new Image(); i.onload = function () { ok(i); }; i.onerror = function () { ko(new Error('Image illisible.')); }; i.src = src; });
  }
  function canvas(w, h) { var c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

  /** Recadre une photo au format du bandeau. y : partie gardée, 0 = haut, 100 = bas. */
  function crop(img, y) {
    var c = canvas(W, H), r = W / H, sw = img.width, sh = sw / r;
    if (sh > img.height) { sh = img.height; sw = sh * r; }
    c.getContext('2d').drawImage(img, (img.width - sw) / 2, (img.height - sh) * y / 100, sw, sh, 0, 0, W, H);
    return c.toDataURL('image/jpeg', 0.86);
  }
  function drawBand(kind) {
    var c = canvas(W, H), x = c.getContext('2d'), k = col(), i;
    x.fillStyle = k[3]; x.fillRect(0, 0, W, H); x.fillStyle = k[1];
    if (kind === 'stripes') for (i = -H; i < W + H; i += 92) { x.beginPath(); x.moveTo(i, H); x.lineTo(i + 26, H); x.lineTo(i + 26 + H, 0); x.lineTo(i + H, 0); x.fill(); }
    if (kind === 'rays') for (i = 0; i < 360; i += 10) {
      var a = i * Math.PI / 180, b = (i + 3) * Math.PI / 180, cy = H * 1.2;
      x.beginPath(); x.moveTo(W / 2, cy); x.lineTo(W / 2 + 1500 * Math.cos(a), cy + 1500 * Math.sin(a)); x.lineTo(W / 2 + 1500 * Math.cos(b), cy + 1500 * Math.sin(b)); x.fill();
    }
    return c.toDataURL('image/png');
  }
  /** Google découpe le logo en rond : il est réduit pour tenir dans le cercle, sur un fond qui le laisse lisible. */
  function drawLogo() {
    var N = 660, c = canvas(N, N), x = c.getContext('2d');
    var initials = function () {
      x.fillStyle = '#141414'; x.fillRect(0, 0, N, N); x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.font = '800 230px system-ui, sans-serif';
      x.fillText((S.title || '?').split(/\s+/).map(function (w) { return w[0] || ''; }).join('').slice(0, 3).toUpperCase(), N / 2, N / 2 + 12);
      return c.toDataURL('image/png');
    };
    if (!S.logo) return Promise.resolve(initials());
    return load(S.logo).then(function (img) {
      var iw = img.width || 300, ih = img.height || 300, k = Math.min(N / iw, N / ih), t = canvas(60, 60), tx = t.getContext('2d');
      tx.drawImage(img, 0, 0, 60, 60);
      var d = tx.getImageData(0, 0, 60, 60).data, sum = 0, n = 0, i;
      for (i = 0; i < d.length; i += 4) if (d[i + 3] > 128) { sum += (d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10; n++; }
      var opaque = d[3] > 250 && d[59 * 4 + 3] > 250 && d[d.length - 1] > 250;
      x.fillStyle = opaque ? 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')' : (n && sum / n > 140 ? '#141414' : '#ffffff');
      x.fillRect(0, 0, N, N);
      k *= opaque && iw === ih ? 1 : 0.7;
      x.drawImage(img, (N - iw * k) / 2, (N - ih * k) / 2, iw * k, ih * k);
      return c.toDataURL('image/png');
    }).catch(initials);
  }

  /** Copie d'une image à la taille voulue, en PNG (seul format accepté par Apple). */
  function resize(src, w, h) {
    return load(src).then(function (i) { var c = canvas(w, h), x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(i, 0, 0, w, h); return c.toDataURL('image/png'); });
  }

  function qr() {
    var d = '', r = 7, x, y;
    [[0, 0], [18, 0], [0, 18]].forEach(function (e) { d += 'M' + e[0] + ' ' + e[1] + 'h7v7h-7zM' + (e[0] + 1) + ' ' + (e[1] + 1) + 'v5h5v-5zM' + (e[0] + 2) + ' ' + (e[1] + 2) + 'h3v3h-3z'; });
    for (y = 0; y < 25; y++) for (x = 0; x < 25; x++) { if ((x < 8 && y < 8) || (x > 16 && y < 8) || (x < 8 && y > 16)) continue; r = (r * 73 + 41) % 1009; if (r % 2) d += 'M' + x + ' ' + y + 'h1v1h-1z'; }
    return '<svg role="img" aria-label="Exemple de QR code" width="130" height="130" viewBox="0 0 25 25" shape-rendering="crispEdges"><path d="' + d + '"/></svg>';
  }

  function status() {
    var d = S.saved;
    if (S.dirty && !(S.stale && d && d.enabled)) return d && d.enabled ? 'Changements non publiés : les clients gardent l\'ancien design.' : 'Pas encore publiée : les clients ne voient rien.';
    if (!d) return 'Pas encore publiée : les clients ne voient rien.';
    if (d.enabled && !d.iphone) return 'Publiez à nouveau pour préparer aussi la carte iPhone.';
    if (!d.enabled) return 'Plus proposée aux clients. Les cartes déjà ajoutées restent dans leur téléphone.';
    if (!S.google && !S.apple) return 'Design enregistré. Les clients ne voient rien tant que les comptes Google et Apple ne sont pas branchés.';
    var end = S.appleEnd ? new Date(S.appleEnd) : null;
    if (end && end - Date.now() < 30 * 864e5) return 'Certificat Apple ' + (end < Date.now() ? 'expiré' : 'à renouveler avant le ' + end.toLocaleDateString('fr-FR')) + ' : sans lui, plus de nouvelles cartes ni de mises à jour sur iPhone.';
    var n = S.appleCards, ip = S.apple ? ' iPhone : ' + n + ' carte' + (n > 1 ? 's' : '') + '.' : ' iPhone : compte Apple pas encore branché.';
    if (!S.google) return 'Publiée.' + ip + ' Android : compte Google pas encore branché.';
    if (d.error) return 'Google n\'a pas accepté le dernier envoi (' + d.error + '). Nouvel essai automatique.';
    return (d.sent ? 'Publiée.' : 'Publiée, envoi à Google en cours.') + ' Android : ' + S.cards + ' carte' + (S.cards > 1 ? 's' : '') + '.' + ip;
  }

  function paint() {
    var box = document.getElementById('wallet-box'); if (!box || !S) return;
    var k = col(), n = ++seq, q = function (s) { return box.querySelector(s); };
    box.querySelectorAll('[data-color]').forEach(function (b) { b.setAttribute('aria-pressed', b.dataset.color === S.color); });
    box.querySelectorAll('[data-band]').forEach(function (b) { b.setAttribute('aria-pressed', b.dataset.band === S.band); var s = b.querySelector('span');
      s.style.backgroundImage = b.dataset.band === 'image' ? (S.image ? 'url(' + S.image + ')' : 'none') : 'url(' + drawBand(b.dataset.band) + ')'; });
    q('.wd-img').style.display = S.band === 'image' ? '' : 'none';
    q('.wd-pos').style.display = S.source ? '' : 'none';
    q('.wd-reuse').style.display = S.loyaltyImage ? '' : 'none';
    var all = function (s, f) { box.querySelectorAll(s).forEach(f); };
    all('.wd-card', function (e) { e.style.background = k[1]; e.style.color = k[2]; });
    all('.wd-name', function (e) { e.textContent = S.title || 'Nom de la carte'; });
    var hero = S.band === 'image' ? S.image : drawBand(S.band);
    all('.wd-hero', function (e) { e.style.backgroundImage = hero ? 'url(' + hero + ')' : 'none'; e.textContent = hero ? '' : 'Choisissez une image'; });
    q('.wd-status').textContent = status();
    q('.wd-publish').disabled = !S.dirty || S.busy;
    q('.wd-publish').textContent = S.busy ? 'Publication…' : S.dirty ? 'Publier' : 'Publiée';
    q('.wd-off').style.display = S.saved && S.saved.enabled && !S.busy ? '' : 'none';
    drawLogo().then(function (u) { if (n === seq) all('.wd-logo', function (e) { e.style.backgroundImage = 'url(' + u + ')'; }); });
  }
  function set(o) { Object.assign(S, o, { dirty: true, stale: false }); paint(); }

  function pick(src) {
    return load(src).then(function (img) { document.getElementById('wd-y').value = 50; set({ source: img, image: crop(img, 50), band: 'image' }); })
      .catch(function (e) { toast(e.message, true); });
  }

  function build(box) {
    box.innerHTML =
      '<h3>Carte sur téléphone (Google Wallet et Apple Wallet)</h3>' +
      '<p class="hint">Le client garde sa carte de fidélité dans son téléphone. Ce design est propre à ce salon et sert pour Android et iPhone ; les points et les récompenses ne changent pas.</p>' +
      '<div class="wd-grid"><div class="wd-form">' +
        '<div><b>Couleur de la carte</b><div class="wd-colors">' + COLORS.map(function (c) { return '<button type="button" data-color="' + c[1] + '" aria-label="' + c[0] + '" title="' + c[0] + '" style="background:' + c[1] + '"></button>'; }).join('') + '</div></div>' +
        '<div><b>Bandeau</b><div class="wd-bands">' + BANDS.map(function (b) { return '<button type="button" data-band="' + b[0] + '"><span></span>' + b[1] + '</button>'; }).join('') + '</div></div>' +
        '<div class="wd-img"><div class="wd-row"><button type="button" class="btn btn-soft wd-file">Choisir une photo</button><button type="button" class="btn btn-soft wd-reuse">Reprendre l\'image de la carte de fidélité</button></div>' +
          '<label class="wd-pos">Partie visible de la photo<input type="range" id="wd-y" min="0" max="100" value="50"></label>' +
          '<div class="hint" style="margin:6px 0 0">Image large, 1032 × 336 px conseillé, recadrée automatiquement.</div><input type="file" accept="image/*" hidden></div>' +
        '<div><label for="wd-title"><b>Nom affiché sur la carte</b></label><input id="wd-title" class="modal-input" maxlength="26" autocomplete="off"></div>' +
        '<div class="hint" style="margin:0">Logo : celui de Réglages. S\'il change, publiez à nouveau.</div>' +
        '<div class="wd-row"><button type="button" class="btn btn-primary wd-publish">Publier</button><button type="button" class="btn btn-ghost wd-off">Ne plus la proposer</button></div>' +
        '<div class="wd-status" role="status"></div>' +
      '</div><div><div class="wd-card"><div class="wd-top"><i class="wd-logo"></i><span class="wd-name"></span></div>' +
        '<div class="wd-line"><span>Points<b>7 / 10</b></span><span style="text-align:right">Client<b>Karim B.</b></span></div>' +
        '<div class="wd-qr"><i>' + qr() + '</i></div><div class="wd-hero"></div></div>' +
        '<div class="wd-cap">Android · Google Wallet</div></div>' +
      '<div><div class="wd-card wd-ios"><div class="wd-top"><i class="wd-logo"></i><span class="wd-name"></span><span class="wd-pts">POINTS<b>7 / 10</b></span></div>' +
        '<div class="wd-hero"></div><div class="wd-line"><span>CLIENT<b>Karim B.</b></span><span style="text-align:right">À 10 POINTS<b>−50 % coupe</b></span></div>' +
        '<div class="wd-qr"><i>' + qr() + '</i></div></div><div class="wd-cap">iPhone · Apple Wallet</div></div></div>' +
      '<div class="hint" style="margin:14px 0 0">Aperçus avec un client et une récompense d\'exemple. Google et Apple placent eux-mêmes les éléments.</div>';
    var file = box.querySelector('input[type=file]');
    box.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      if (b.dataset.color) set({ color: b.dataset.color });
      else if (b.dataset.band) { set({ band: b.dataset.band }); if (b.dataset.band === 'image' && !S.image) file.click(); }
      else if (b.classList.contains('wd-file')) file.click();
      else if (b.classList.contains('wd-reuse')) pick(S.loyaltyImage);
      else if (b.classList.contains('wd-publish')) publish();
      else if (b.classList.contains('wd-off')) off();
    });
    file.addEventListener('change', function () {
      var f = file.files[0]; file.value = ''; if (!f) return;
      var r = new FileReader(); r.onload = function () { pick(r.result); }; r.readAsDataURL(f);
    });
    box.querySelector('#wd-y').addEventListener('input', function (e) { set({ image: crop(S.source, Number(e.target.value)) }); });
    box.querySelector('#wd-title').addEventListener('input', function (e) { set({ title: e.target.value.trim() }); });
  }

  function publish() {
    if (!S.title) return toast('Donnez un nom à la carte.', true);
    if (S.band === 'image' && !S.image) return toast('Choisissez une image pour le bandeau.', true);
    S.busy = true; paint();
    drawLogo().then(function (logo) {
      var hero = S.band === 'image' ? S.image : drawBand(S.band);
      return Promise.all([resize(logo, 87, 87), resize(logo, 100, 100), resize(hero, 750, 244)]).then(function (a) {
        return api('/api/owner/wallet-design', { method: 'PUT', body: { title: S.title, color: S.color, band: S.band, logo: logo, hero: hero, apple: { icon: a[0], logo: a[1], strip: a[2] } } });
      });
    }).then(function () { toast('Design publié'); return window.loadWalletDesign(); })
      .catch(function (e) { S.busy = false; paint(); toast(e.message, true); });
  }
  function off() {
    showConfirm('Les clients ne verront plus le bouton d\'ajout. Les cartes déjà dans leur téléphone y restent et leurs points continuent de se mettre à jour.', { title: 'Ne plus proposer la carte ?', confirmLabel: 'Ne plus la proposer' })
      .then(function (ok) { if (ok) return api('/api/owner/wallet-design/disable', { method: 'POST' }).then(window.loadWalletDesign); })
      .catch(function (e) { toast(e.message, true); });
  }

  window.loadWalletDesign = function () {
    var box = document.getElementById('wallet-box'); if (!box) return Promise.resolve();
    return api('/api/owner/wallet-design').then(function (r) {
      var d = r.design;
      S = { google: r.google, cards: r.cards, apple: r.apple, appleCards: r.apple_cards, appleEnd: r.apple_end, saved: d, stale: Boolean(d && !d.iphone), dirty: !d || !d.enabled || !d.iphone, busy: false, source: null,
        title: d ? d.title : String(currentSalonName || '').slice(0, 26), color: d ? d.color : COLORS[0][1], band: d ? d.band : 'plain', image: d ? d.hero : null,
        logo: currentSalonLogo, loyaltyImage: null };
      if (!box.firstChild) build(box);
      box.querySelector('#wd-title').value = S.title;
      paint();
      var mine = S;
      // Envoi à Google en cours : l'état affiché se met à jour tout seul (sauf si on a recommencé à modifier).
      if (d && d.enabled && r.google && !d.sent) setTimeout(function () { if (S === mine && !S.dirty && box.offsetParent) window.loadWalletDesign(); }, 6000);
      api('/api/owner/loyalty-cards?images=1').then(function (x) { var c = (x.items || [])[0]; if (S === mine && c && c.image_url) { S.loyaltyImage = c.image_url; paint(); } }).catch(function () {});
    }).catch(function (e) { toast(e.message, true); });
  };
})();

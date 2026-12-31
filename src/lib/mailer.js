const nodemailer = require('nodemailer');
const { AsyncLocalStorage } = require('async_hooks');
const forceStore = new AsyncLocalStorage();
/** Exécute fn en ignorant la pause (ex. l'admin teste ses modèles d'emails sur sa propre adresse). */
function forceSend(fn) { return forceStore.run({ force: true }, fn); }
const { getSettings, pool } = require('../db');

// Un transport par salon, chacun avec sa propre config SMTP.
const cache = new Map();

// Pause des messages aux clients (Réglages > Notifications email, interrupteur « Envoyer les emails aux clients ») :
// pendant une transition depuis un autre logiciel (import de RDV), aucun email lié aux RDV ni automatique ne part
// vers les clients (confirmation, rappel, annulation, report, fermeture du salon, « c'est bientôt votre tour »,
// envois groupés). Restent permis : les tests de l'admin, ceux que le client demande lui-même (vérification de son
// email, mot de passe oublié) et ceux d'une action faite avec lui au salon (carte cadeau, activation fidélité).
// L'envoi est simplement ignoré, sans erreur : la réservation, l'annulation, etc. aboutissent normalement.
const PAUSED_TX = { sendMail: async () => ({ skipped: 'client_emails_paused' }) };
async function emailsPaused(salonId) {
  const s = await getSettings(salonId);
  return String(s.client_emails_paused) === '1';
}

// Nom affiché du salon : celui des réglages, sinon le vrai nom du salon (jamais un nom générique).
async function salonDisplayName(salonId, s) {
  if (s.salon_name) return s.salon_name;
  try { const [[row]] = await pool.query('SELECT name FROM salons WHERE id = ?', [salonId]); return (row && row.name) || ''; }
  catch (e) { return ''; }
}

async function getTransport(salonId, opts) {
  const forced = (opts && opts.force) || (forceStore.getStore() || {}).force;
  if (!forced && await emailsPaused(salonId)) {
    const s = await getSettings(salonId);
    return { from: s.smtp_from || s.smtp_user || '', salon: await salonDisplayName(salonId, s), tx: PAUSED_TX, paused: true };
  }
  if (cache.has(salonId)) return cache.get(salonId);
  const s = await getSettings(salonId);
  if (!s.smtp_host) throw new Error('SMTP non configuré (Dashboard > Réglages)');

  const entry = {
    from: s.smtp_from || s.smtp_user,
    salon: await salonDisplayName(salonId, s),
    tx: nodemailer.createTransport({
      host: s.smtp_host,
      port: Number(s.smtp_port || 587),
      secure: Number(s.smtp_port) === 465,
      auth: s.smtp_user ? { user: s.smtp_user, pass: s.smtp_pass } : undefined
    })
  };
  cache.set(salonId, entry);
  return entry;
}

function invalidateTransportLocal(salonId) {
  if (salonId) cache.delete(salonId);
  else cache.clear();
}
// Réglages email changés : la connexion SMTP gardée en mémoire est oubliée dans TOUS les exemplaires de l'app.
const bus = require('./clusterBus');
bus.on('mailer:invalidate', (salonId) => invalidateTransportLocal(salonId || null));
function invalidateTransport(salonId) { bus.publish('mailer:invalidate', salonId || null); }

/**
 * Remplace les jetons {{nom}} d'un modèle personnalisé par les
 * valeurs réelles - jamais utilisé si le modèle est vide (le
 * comportement par défaut, codé en dur, reste alors inchangé).
 */
// Échappement HTML de toute valeur insérée dans la version HTML d'un email : un nom de client (saisi par
// n'importe qui sur la page de réservation publique) ne doit jamais pouvoir injecter un lien ou du HTML dans
// un email envoyé au nom du salon.
function h(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function escTokens(tokens) {
  const out = {};
  Object.keys(tokens).forEach((k) => { out[k] = h(tokens[k]); });
  return out;
}

function applyTemplate(customText, tokens) {
  let out = customText;
  Object.keys(tokens).forEach((k) => {
    out = out.split('{{' + k + '}}').join(tokens[k] == null ? '' : String(tokens[k]));
  });
  return out;
}

async function sendTurnSoon(salonId, to, name, waitMin) {
  const { tx, from, salon } = await getTransport(salonId);
  const s = await getSettings(salonId);
  const tokens = { client_name: name, wait_min: waitMin, salon };
  const customSubject = s.email_tpl_turn_soon_subject ? applyTemplate(s.email_tpl_turn_soon_subject, tokens) : '';
  const customBody = s.email_tpl_turn_soon_body ? applyTemplate(s.email_tpl_turn_soon_body, tokens) : '';
  const customBodyHtml = s.email_tpl_turn_soon_body ? applyTemplate(s.email_tpl_turn_soon_body, escTokens(tokens)) : '';

  await tx.sendMail({
    from,
    to,
    subject: customSubject || 'Votre tour approche',
    text: customBody ||
      (`Bonjour ${name},\n\nVotre tour est estimé dans environ ${waitMin} minutes.\n` +
       `Merci de revenir vers le salon d'ici là.\n\n${salon}`),
    html: customBody
      ? customBodyHtml.replace(/\n/g, '<br>')
      : (`<p>Bonjour ${h(name)},</p>` +
         `<p>Votre tour est estimé dans environ <strong>${h(waitMin)} minutes</strong>.</p>` +
         `<p>Merci de revenir vers le salon d'ici là.</p>` +
         `<p>${h(salon)}</p>`)
  });
}

/**
 * Rappel d'un RDV programmé à l'avance, N minutes avant l'heure fixée
 * (notify_before_min) - distinct de sendTurnSoon (file d'attente
 * physique en temps réel), qui ne convient pas ici : un horaire de
 * RDV est fixe et connu, pas une estimation dynamique de position.
 */
async function sendAppointmentReminder(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  const s = await getSettings(salonId);
  const tokens = { client_name: info.clientName, service_name: info.serviceName, when: info.when, salon };
  const customSubject = s.email_tpl_reminder_subject ? applyTemplate(s.email_tpl_reminder_subject, tokens) : '';
  const customBody = s.email_tpl_reminder_body ? applyTemplate(s.email_tpl_reminder_body, tokens) : '';
  const customBodyHtml = s.email_tpl_reminder_body ? applyTemplate(s.email_tpl_reminder_body, escTokens(tokens)) : '';

  await tx.sendMail({
    from,
    to,
    subject: customSubject || `Rappel — votre rendez-vous chez ${salon}`,
    text: customBody || `Bonjour ${info.clientName},\n\nPetit rappel : votre rendez-vous (${info.serviceName}) est prévu ${info.when}.\n\n${salon}`,
    html: customBody
      ? customBodyHtml.replace(/\n/g, '<br>')
      : (`<p>Bonjour ${h(info.clientName)},</p>` +
         `<p>Petit rappel : votre rendez-vous (<strong>${h(info.serviceName)}</strong>) est prévu <strong>${h(info.when)}</strong>.</p>` +
         `<p>${h(salon)}</p>`)
  });
}

/** Règle des deux paliers (prestation / produit), ou l'ancien palier unique si seul `threshold` est fourni. */
function loyaltyRuleText(info) {
  const svc = info.serviceThreshold || info.threshold;
  const prod = info.productThreshold || info.threshold;
  if (svc === prod) return `Dès ${svc} points, vous profitez d'une réduction sur une prestation ou un produit, utilisable dès votre prochaine visite.`;
  return `Dès ${svc} points, vous profitez d'une réduction sur une prestation, et dès ${prod} points d'une réduction sur un produit.`;
}

async function sendLoyaltyActivation(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  // Plusieurs cartes : info.cards = [{ name, rule }] (une ligne par carte activée) ; sinon l'ancienne règle à deux paliers.
  // Les règles (paliers) sont relues sur la carte au moment de l'envoi : un palier ajouté par l'admin y figure d'office.
  const cards = Array.isArray(info.cards) && info.cards.length ? info.cards : null;
  const title = cards && cards.length > 1 ? 'Vos cartes de fidélité sont activées' : 'Votre carte de fidélité est activée';
  const intro = cards
    ? (cards.length > 1 ? `Vos cartes de fidélité chez ${salon} viennent d'être activées !` : `Votre ${cards[0].name} chez ${salon} vient d'être activée !`)
    : `Votre carte de fidélité chez ${salon} vient d'être activée !`;
  const rules = cards ? cards.map((c) => `${c.name} : ${c.rule}`) : [loyaltyRuleText(info)];
  const plural = cards && cards.length > 1;
  // Suivre ses points : la carte est liée à CET email ; le compte client du salon montre points et récompenses.
  // Déjà un compte avec cet email -> « Voir ma carte » (connexion) ; sinon -> « Créer mon compte » (inscription).
  const url = info.accountUrl || '';
  const linked = `${plural ? 'Vos cartes sont liées' : 'Votre carte est liée'} à cette adresse email (${to}).`;
  const follow = info.hasAccount
    ? `Dans votre compte client, vous voyez vos points, vos récompenses disponibles, et vous pouvez réserver en ligne.`
    : `Créez votre compte client avec cette même adresse email : vous y verrez vos points, vos récompenses disponibles, et vous pourrez réserver en ligne.`;
  const btn = info.hasAccount ? (plural ? 'Voir mes cartes de fidélité' : 'Voir ma carte de fidélité') : 'Créer mon compte';
  const rewards = `Dès qu'un palier est atteint, la récompense vous est proposée à l'encaissement au salon, à partir de votre passage suivant.`;
  await tx.sendMail({
    from,
    to,
    subject: title + ' — ' + salon,
    text: `Bonjour ${info.clientName},\n\n${intro}\n\n` +
          `À chaque passage réglé, vous gagnez 1 point.\n${rules.join('\n')}\n\n` +
          `Suivre vos points\n${linked} ${follow}` + (url ? `\n${btn} : ${url}` : '') + `\n\n` +
          (info.walletUrl ? `Votre carte dans votre téléphone Android\nAjouter à Google Wallet : ${info.walletUrl}\n\n` : '') +
          (info.walletAppleUrl ? `Votre carte dans votre iPhone\nAjouter à Apple Wallet : ${info.walletAppleUrl}\n\n` : '') +
          `Vos récompenses\n${rewards}\n\n${salon}`,
    html: `<p>Bonjour ${h(info.clientName)},</p>` +
          `<p>${h(intro)}</p>` +
          `<p>À chaque passage réglé, vous gagnez 1 point.</p>` +
          (rules.length > 1 ? '<ul>' + rules.map((r) => `<li>${h(r)}</li>`).join('') + '</ul>' : `<p>${h(rules[0])}</p>`) +
          `<p><strong>Suivre vos points</strong><br>${h(linked)} ${h(follow)}</p>` +
          (url ? `<p><a href="${h(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${h(btn)}</a></p>` : '') +
          (info.walletUrl || info.walletAppleUrl ? `<p><strong>Votre carte dans votre téléphone</strong><br>Vos points s'y mettent à jour tout seuls.</p>` : '') +
          (info.walletAppleUrl ? `<p>iPhone (à ouvrir sur votre iPhone)<br><a href="${h(info.walletAppleUrl)}" style="display:inline-block;background:#1f1f1f;color:#fff;text-decoration:none;padding:12px 20px;border-radius:99px;font-weight:600">Ajouter à Apple Wallet</a></p>` : '') +
          (info.walletUrl ? `<p>Android<br><a href="${h(info.walletUrl)}" style="display:inline-block;background:#1f1f1f;color:#fff;text-decoration:none;padding:12px 20px;border-radius:99px;font-weight:600">Ajouter à Google Wallet</a></p>` : '') +
          `<p><strong>Vos récompenses</strong><br>${h(rewards)}</p>` +
          `<p>${h(salon)}</p>`
  });
}

/** QR code d'une carte cadeau dans un email : image jointe (affichée dans le texte) + la balise qui la montre. */
function giftQr(code, i = 0) {
  const S = require('./giftScan'), scan = S.toScan(code), cid = 'carte-cadeau-' + i + '@thebarberone';
  return scan ? { files: [{ filename: 'carte-cadeau.png', content: S.qrPng(scan, 8), contentType: 'image/png', cid }],
    img: `<p><img src="cid:${cid}" width="160" height="160" alt="QR code à montrer à la caisse"></p>` } : { files: [], img: '' };
}
/** Les emails du salon sont-ils configurés ? */
async function mailReady(salonId) { try { await getTransport(salonId, { force: true }); return true; } catch (e) { return false; } }

/** Client sans son code : ses cartes, leur solde, le code et le QR code. */
async function sendGiftCode(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  const url = info.accountUrl || '', q = info.cards.map((c, i) => giftQr(c.code, i));
  await tx.sendMail({
    from, to, attachments: [].concat(...q.map((x) => x.files)),
    subject: 'Votre carte cadeau : code et solde — ' + salon,
    text: `Bonjour ${info.recipientName},\n\n` + info.cards.map((c) => `Il vous reste : ${c.left}\nVotre code : ${c.code}\n`).join('\n') + `\nMontrez ce code à la caisse.\n` + (url ? `\nVoir ma carte : ${url}\n` : '') + `\n${salon}`,
    html: `<p>Bonjour ${h(info.recipientName)},</p>` + info.cards.map((c, i) => `<p style="font-size:18px">Il vous reste <strong>${h(c.left)}</strong></p>` +
            `<p style="font-size:20px;font-weight:700;letter-spacing:2px">${h(c.code)}</p>` + q[i].img).join('') +
          `<p>Montrez ce code à la caisse.</p>` +
          (url ? `<p><a href="${h(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Voir ma carte</a></p>` : '') + `<p>${h(salon)}</p>`
  });
}

async function sendGiftConfirmation(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  // Carte en crédit : on la dépense en plusieurs fois. En ligne : compte client ouvert avec CET email (la carte y apparaît
  // toute seule). Au salon : le code, à la caisse ou à la borne. info.left : solde actuel (renvoi du code après usage).
  const url = info.accountUrl || '', items = (info.items || []).map((it) => `${it.quantity} × ${it.item_name}`).join(', ');
  const qr = giftQr(info.code), left = info.leftEur && info.leftEur !== info.amountEur ? info.leftEur : '';
  const online = 'connectez-vous à votre compte client (ou créez-le) avec cette adresse email : votre solde y apparaît dans « Ma carte cadeau ». Choisissez-la au moment de confirmer votre rendez-vous.';
  await tx.sendMail({
    from,
    to,
    attachments: qr.files,
    subject: 'Votre carte cadeau — ' + salon,
    text: `Bonjour ${info.recipientName},\n\n` +
          `Une carte cadeau de ${info.amountEur} vous a été offerte chez ${salon} !\n` + (left ? `Il vous reste ${left}.\n` : '') + (items ? `Pensée pour : ${items}\n` : '') +
          `\nVotre code : ${info.code}\n\n` +
          `Vous pouvez la dépenser en plusieurs fois : le reste est gardé pour la prochaine fois.\n\n` +
          `- En ligne : ${online}` + (url ? `\n  ${url}` : '') + `\n\n` +
          `- Au salon : donnez ce code à la caisse, ou saisissez-le sur la borne.\n\n${salon}`,
    html: `<p>Bonjour ${h(info.recipientName)},</p>` +
          `<p>Une carte cadeau de <strong>${h(info.amountEur)}</strong> vous a été offerte chez ${h(salon)} !</p>` +
          (left ? `<p>Il vous reste <strong>${h(left)}</strong>.</p>` : '') + (items ? `<p>Pensée pour : ${h(items)}</p>` : '') +
          `<p style="font-size:20px;font-weight:700;letter-spacing:2px">${h(info.code)}</p>` + qr.img +
          `<p>Vous pouvez la dépenser en plusieurs fois : le reste est gardé pour la prochaine fois.</p>` +
          `<p><strong>En ligne</strong> : ${h(online)}</p>` +
          (url ? `<p><a href="${h(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Voir ma carte et réserver</a></p>` : '') +
          `<p><strong>Au salon</strong> : donnez ce code à la caisse, ou saisissez-le sur la borne.</p>` +
          `<p>${h(salon)}</p>`
  });
}

/** À chaque utilisation (ou correction par le salon) : ce qui a bougé et le nouveau solde. Un usage frauduleux se voit tout de suite. */
async function sendGiftUsed(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  const what = info.adjusted ? `Le salon a corrigé le solde de votre carte cadeau : ${info.adjusted}.` : `${info.used} viennent d'être utilisés sur votre carte cadeau.`;
  const lines = info.lines || [], url = info.accountUrl || '';
  const warn = "Ce n'était pas vous ? Prévenez le salon : il peut bloquer la carte tout de suite.";
  await tx.sendMail({
    from, to,
    subject: 'Votre carte cadeau : il reste ' + info.left + ' — ' + salon,
    text: `Bonjour ${info.recipientName},\n\n${what}\n\n` + lines.map((l) => `- ${l.name} : ${l.price}\n`).join('') + `\nIl vous reste : ${info.left}\n` + (url ? `\nVoir ma carte : ${url}\n` : '') + `\n${warn}\n\n${salon}`,
    html: `<p>Bonjour ${h(info.recipientName)},</p><p>${h(what)}</p>` +
          (lines.length ? `<ul>${lines.map((l) => `<li>${h(l.name)} : ${h(l.price)}</li>`).join('')}</ul>` : '') +
          `<p style="font-size:18px">Il vous reste <strong>${h(info.left)}</strong></p>` +
          (url ? `<p><a href="${h(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Voir ma carte</a></p>` : '') +
          `<p style="color:#666">${h(warn)}</p><p>${h(salon)}</p>`
  });
}

/** Nouvel achat ajouté sur la carte qu'il a déjà : même code, nouveau solde. */
async function sendGiftTopUp(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  const url = info.accountUrl || '', qr = giftQr(info.code);
  await tx.sendMail({
    from, to, attachments: qr.files,
    subject: info.added + ' ajoutés sur votre carte cadeau — ' + salon,
    text: `Bonjour ${info.recipientName},\n\n${info.added} viennent d'être ajoutés sur votre carte cadeau chez ${salon} !\n\nIl vous reste : ${info.left}\nVotre code ne change pas : ${info.code}\n` +
          (url ? `\nVoir ma carte et réserver : ${url}\n` : '') + `\n${salon}`,
    html: `<p>Bonjour ${h(info.recipientName)},</p><p><strong>${h(info.added)}</strong> viennent d'être ajoutés sur votre carte cadeau chez ${h(salon)} !</p>` +
          `<p style="font-size:18px">Il vous reste <strong>${h(info.left)}</strong></p>` +
          `<p>Votre code ne change pas : <strong style="font-size:20px;letter-spacing:2px">${h(info.code)}</strong></p>` + qr.img +
          (url ? `<p><a href="${h(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Voir ma carte et réserver</a></p>` : '') +
          `<p>${h(salon)}</p>`
  });
}

async function sendTest(salonId, to) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  await tx.sendMail({
    from,
    to,
    subject: 'Test SMTP — ' + salon,
    text: 'Si vous lisez ceci, la configuration SMTP fonctionne.'
  });
}

async function sendAppointmentConfirmation(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  const s = await getSettings(salonId);
  const tokens = {
    client_name: info.clientName, when: info.when, service_name: info.serviceName,
    barber_name: info.barberName || '', salon, cancel_url: info.cancelUrl,
    gift_info: info.giftNote || ''
  };
  const customSubject = s.email_tpl_confirmation_subject ? applyTemplate(s.email_tpl_confirmation_subject, tokens) : '';
  const customBody = s.email_tpl_confirmation_body ? applyTemplate(s.email_tpl_confirmation_body, tokens) : '';
  const customBodyHtml = s.email_tpl_confirmation_body ? applyTemplate(s.email_tpl_confirmation_body, escTokens(tokens)) : '';

  await tx.sendMail({
    from,
    to,
    subject: customSubject || ('Confirmation de votre rendez-vous — ' + salon),
    text: customBody ||
      (`Bonjour ${info.clientName},\n\n` +
       `Votre rendez-vous chez ${salon} est confirmé :\n` +
       `${info.when} — ${info.serviceName}${info.barberName ? ' avec ' + info.barberName : ''}\n` +
       (info.giftNote ? `\n🎁 ${info.giftNote}\n` : '') +
       `\nBesoin d'annuler ? ${info.cancelUrl}\n\n${salon}`),
    html: customBody
      ? customBodyHtml.replace(/\n/g, '<br>')
      : (`<p>Bonjour ${h(info.clientName)},</p>` +
         `<p>Votre rendez-vous chez ${h(salon)} est confirmé :</p>` +
         `<p><strong>${h(info.when)}</strong><br>${h(info.serviceName)}${h(info.barberName ? ' avec ' + info.barberName : '')}</p>` +
         (info.giftNote ? `<p>🎁 ${h(info.giftNote)}</p>` : '') +
         `<p><a href="${h(info.cancelUrl)}">Annuler ce rendez-vous</a></p>` +
         `<p>${h(salon)}</p>`)
  });
}

/**
 * Confirmation d'une reservation a plusieurs : un seul mail qui liste chaque personne (heure, prestation,
 * coiffeur) avec son lien d'annulation, plus « Tout annuler ».
 */
async function sendGroupAppointmentConfirmation(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lines = info.items.map((it) =>
    `${it.personName} — ${it.when} — ${it.serviceName}${it.barberName ? ' avec ' + it.barberName : ''}`);
  await tx.sendMail({
    from,
    to,
    subject: 'Confirmation de vos rendez-vous — ' + salon,
    text:
      `Bonjour ${info.clientName},\n\n` +
      `Vos rendez-vous chez ${salon} sont confirmés :\n\n` +
      info.items.map((it, i) => `• ${lines[i]}\n  Annuler : ${it.cancelUrl}`).join('\n') +
      `\n\nTout annuler d'un coup : ${info.cancelAllUrl}\n\n${salon}`,
    html:
      `<p>Bonjour ${esc(info.clientName)},</p>` +
      `<p>Vos rendez-vous chez ${esc(salon)} sont confirmés :</p>` +
      '<ul>' + info.items.map((it) =>
        `<li><strong>${esc(it.personName)}</strong> — ${esc(it.when)}<br>${esc(it.serviceName)}${it.barberName ? ' avec ' + esc(it.barberName) : ''}<br>` +
        `<a href="${esc(it.cancelUrl)}">Annuler ce rendez-vous</a></li>`).join('') + '</ul>' +
      `<p><a href="${esc(info.cancelAllUrl)}">Tout annuler</a></p>` +
      `<p>${esc(salon)}</p>`
  });
}

/**
 * Annulation à l'initiative du SALON (pas du client) - texte
 * volontairement différent (excuses), distinct de l'annulation
 * self-service (client via son lien/compte), qui n'envoie aucun
 * email puisque le client sait déjà qu'il vient d'annuler lui-même.
 */
async function sendAppointmentCancelledByAdmin(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  const s = await getSettings(salonId);
  const customMessage = info.customMessage ? String(info.customMessage).trim() : '';
  const defaultReasonText = customMessage || "N'hésitez pas à nous recontacter pour reprendre un nouveau rendez-vous.";
  const tokens = {
    client_name: info.clientName, when: info.when, service_name: info.serviceName,
    salon, custom_message: defaultReasonText
  };
  const customSubject = s.email_tpl_cancelled_subject ? applyTemplate(s.email_tpl_cancelled_subject, tokens) : '';
  const customBody = s.email_tpl_cancelled_body ? applyTemplate(s.email_tpl_cancelled_body, tokens) : '';
  const customBodyHtml = s.email_tpl_cancelled_body ? applyTemplate(s.email_tpl_cancelled_body, escTokens(tokens)) : '';

  await tx.sendMail({
    from,
    to,
    subject: customSubject || ('Votre rendez-vous a été annulé — ' + salon),
    text: customBody ||
      (`Bonjour ${info.clientName},\n\n` +
       `Nous sommes désolés de vous informer que votre rendez-vous du ${info.when} ` +
       `(${info.serviceName}) chez ${salon} a dû être annulé.\n` +
       `${defaultReasonText}\n\n` +
       `Toutes nos excuses pour la gêne occasionnée.\n\n${salon}`),
    html: customBody
      ? customBodyHtml.replace(/\n/g, '<br>')
      : (`<p>Bonjour ${h(info.clientName)},</p>` +
         `<p>Nous sommes désolés de vous informer que votre rendez-vous du <strong>${h(info.when)}</strong> ` +
         `(${h(info.serviceName)}) chez ${h(salon)} a dû être annulé.</p>` +
         `<p>${h(defaultReasonText).replace(/\n/g, '<br>')}</p>` +
         `<p>Toutes nos excuses pour la gêne occasionnée.</p>` +
         `<p>${h(salon)}</p>`)
  });
}

/**
 * Confirmation qu'un RDV a été modifié (nouvel horaire/coiffeur) à
 * l'initiative du salon.
 */
async function sendAppointmentRescheduled(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  const s = await getSettings(salonId);
  const tokens = {
    client_name: info.clientName, when: info.when, service_name: info.serviceName,
    barber_name: info.barberName || '', salon, cancel_url: info.cancelUrl
  };
  const customSubject = s.email_tpl_rescheduled_subject ? applyTemplate(s.email_tpl_rescheduled_subject, tokens) : '';
  const customBody = s.email_tpl_rescheduled_body ? applyTemplate(s.email_tpl_rescheduled_body, tokens) : '';
  const customBodyHtml = s.email_tpl_rescheduled_body ? applyTemplate(s.email_tpl_rescheduled_body, escTokens(tokens)) : '';

  await tx.sendMail({
    from,
    to,
    subject: customSubject || ('Votre rendez-vous a été modifié — ' + salon),
    text: customBody ||
      (`Bonjour ${info.clientName},\n\n` +
       `Votre rendez-vous chez ${salon} a été modifié.\n\n` +
       `Nouvel horaire : ${info.when} — ${info.serviceName}${info.barberName ? ' avec ' + info.barberName : ''}\n\n` +
       `Besoin d'annuler ? ${info.cancelUrl}\n\n${salon}`),
    html: customBody
      ? customBodyHtml.replace(/\n/g, '<br>')
      : (`<p>Bonjour ${h(info.clientName)},</p>` +
         `<p>Votre rendez-vous chez ${h(salon)} a été modifié.</p>` +
         `<p>Nouvel horaire :<br><strong>${h(info.when)}</strong><br>${h(info.serviceName)}${h(info.barberName ? ' avec ' + info.barberName : '')}</p>` +
         `<p><a href="${h(info.cancelUrl)}">Annuler ce rendez-vous</a></p>` +
         `<p>${h(salon)}</p>`)
  });
}

/** « Modifier la prestation » d'un RDV : nouvelle prestation, horaire, durée et prix. */
async function sendAppointmentServicesChanged(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  await tx.sendMail({
    from,
    to,
    subject: 'Votre rendez-vous a été modifié — ' + salon,
    text: `Bonjour ${info.clientName},\n\n` +
      `La prestation de votre rendez-vous chez ${salon} a été modifiée.\n\n` +
      `Prestation : ${info.serviceName} (${info.durationMin} min) — ${info.price}\n` +
      `Horaire : ${info.when}${info.barberName ? ' avec ' + info.barberName : ''}\n\n` +
      `Besoin d'annuler ? ${info.cancelUrl}\n\n${salon}`,
    html: `<p>Bonjour ${h(info.clientName)},</p>` +
      `<p>La prestation de votre rendez-vous chez ${h(salon)} a été modifiée.</p>` +
      `<p>Prestation : <strong>${h(info.serviceName)}</strong> (${h(String(info.durationMin))} min) — ${h(info.price)}<br>` +
      `Horaire : <strong>${h(info.when)}</strong>${h(info.barberName ? ' avec ' + info.barberName : '')}</p>` +
      `<p><a href="${h(info.cancelUrl)}">Annuler ce rendez-vous</a></p>` +
      `<p>${h(salon)}</p>`
  });
}

/** RDV en ligne sans compte : le code à 6 chiffres qui vérifie l'email (part même si les emails clients sont en pause). */
// Durée de validité du code en clair : « 5 minutes », « 60 secondes ».
function ttlLabel(sec) {
  const n = Number(sec) || 60;
  return n % 60 === 0 && n >= 120 ? (n / 60) + ' minutes' : n + ' secondes';
}
async function sendBookingCode(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  const spaced = info.code.slice(0, 3) + ' ' + info.code.slice(3);
  const lines = info.lines || [];
  await tx.sendMail({
    from,
    to,
    subject: spaced + ' — votre code pour confirmer le rendez-vous',
    text: `Bonjour ${info.clientName || ''},\n\n` +
      `Votre code pour confirmer votre rendez-vous chez ${salon} :\n\n${spaced}\n\n` +
      `Valable ${ttlLabel(info.ttlSec)}. Passé ce délai, demandez un nouveau code sur la page.\n\n` +
      (lines.length ? lines.join('\n') + '\n\n' : '') +
      `Vous n'avez rien demandé ? Ignorez cet email : aucun rendez-vous ne sera pris sans ce code.\n\n${salon}`,
    html: `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;text-align:center;color:#1d1d1f">` +
      `<p style="color:#6e6e73;font-weight:700;letter-spacing:.04em">${h(String(salon).toUpperCase())}</p>` +
      `<h2 style="margin:18px 0 6px">Votre code de vérification</h2>` +
      `<p>Bonjour ${h(info.clientName || '')}, saisissez ce code sur la page de réservation pour confirmer votre rendez-vous.</p>` +
      `<p style="display:inline-block;background:#f2f2f6;border-radius:14px;padding:14px 26px;font-size:36px;font-weight:800;letter-spacing:8px;margin:16px 0 6px">${h(spaced)}</p>` +
      `<p style="color:#6e6e73;font-size:13px">Valable ${h(ttlLabel(info.ttlSec))}. Passé ce délai, demandez un nouveau code sur la page.</p>` +
      (lines.length ? `<p style="color:#3a3a3c;font-size:14px;margin-top:22px">${lines.map(h).join('<br>')}</p>` : '') +
      `<p style="color:#8e8e93;font-size:12px;margin-top:22px">Vous n'avez rien demandé ? Ignorez cet email : aucun rendez-vous ne sera pris sans ce code.</p></div>`
  });
}

async function sendClientVerificationEmail(salonId, to, verifyUrl, options = {}) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  // Création de compte : texte modifiable (Réglages > Notifications email). Le lien est TOUJOURS présent :
  // sans lui le client ne pourrait jamais activer son compte (ajouté à la fin si le modèle l'a retiré).
  const s = options.change ? {} : await getSettings(salonId);
  if (s.email_tpl_signup_subject || s.email_tpl_signup_body) {
    const tokens = { salon, verify_url: verifyUrl };
    const defaultBody = `Bienvenue ! Cliquez sur ce lien pour confirmer votre adresse email et activer votre compte chez {{salon}} (valable 24 heures) :\n\n{{verify_url}}\n\nSi vous n'êtes pas à l'origine de cette inscription, ignorez simplement cet email.`;
    let body = s.email_tpl_signup_body || defaultBody;
    if (body.indexOf('{{verify_url}}') === -1) body += '\n\n{{verify_url}}';
    const link = `<a href="${h(verifyUrl)}">${h(verifyUrl)}</a>`;
    await tx.sendMail({
      from,
      to,
      subject: applyTemplate(s.email_tpl_signup_subject || 'Confirmez votre adresse email — {{salon}}', tokens),
      text: applyTemplate(body, tokens),
      html: applyTemplate(body, Object.assign(escTokens(tokens), { verify_url: link })).replace(/\n/g, '<br>')
    });
    return;
  }
  await tx.sendMail({
    from,
    to,
    subject: (options.change ? 'Confirmez votre nouvelle adresse email — ' : 'Confirmez votre adresse email — ') + salon,
    text: (options.change ? `Confirmez votre nouvelle adresse email ` : `Bienvenue ! Cliquez sur ce lien pour confirmer votre adresse email et activer votre compte `) +
          `chez ${salon} (valable ${options.change ? '15 minutes' : '24 heures'}) :\n\n${verifyUrl}\n\n` +
          `Si vous n'êtes pas à l'origine de cette inscription, ignorez simplement cet email.`,
    html: `<p>${options.change ? 'Confirmez votre nouvelle adresse email' : 'Bienvenue ! Cliquez sur ce lien pour confirmer votre adresse email et activer votre compte'} ` +
          `chez ${h(salon)} (valable ${options.change ? '15 minutes' : '24 heures'}) :</p>` +
          `<p><a href="${h(verifyUrl)}">${h(verifyUrl)}</a></p>` +
          `<p>Si vous n'êtes pas à l'origine de cette inscription, ignorez simplement cet email.</p>`
  });
}

async function sendAdminEmailVerification(salonId, to, url) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  const subject = 'Confirmez votre nouvelle adresse email — ' + salon;
  const msg = 'Vous avez demandé à modifier l’adresse email de votre compte administrateur. Cliquez sur le lien suivant dans les 15 minutes pour confirmer. Si vous n’êtes pas à l’origine de cette demande, ignorez cet email.';
  await tx.sendMail({ from, to, subject,
    text: msg + '\\n\\n' + url,
    html: '<p>' + h(msg) + '</p><p><a href="' + h(url) + '">Confirmer mon adresse email</a></p>' });
}

async function sendClientSecurityNotice(salonId, to, subject, message) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  await tx.sendMail({ from, to, subject: subject + ' — ' + salon,
    text: message, html: '<p>' + h(message) + '</p>' });
}

async function sendClientPasswordReset(salonId, to, resetUrl) {
  const { tx, from, salon } = await getTransport(salonId, { force: true });
  await tx.sendMail({
    from,
    to,
    subject: 'Réinitialisation de votre mot de passe — ' + salon,
    text: `Cliquez sur ce lien pour choisir un nouveau mot de passe (valable 1 heure) :\n\n${resetUrl}\n\n` +
          `Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.`,
    html: `<p>Cliquez sur ce lien pour choisir un nouveau mot de passe (valable 1 heure) :</p>` +
          `<p><a href="${h(resetUrl)}">${h(resetUrl)}</a></p>` +
          `<p>Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet email.</p>`
  });
}

/**
 * Fermeture exceptionnelle du salon (férié, fermeture urgente...) -
 * envoyée à tous les clients connus du salon. Message par défaut
 * générique, ou message personnalisé fourni par l'admin (ex: raison
 * précise d'une fermeture d'urgence).
 */
async function sendSalonClosureNotice(salonId, to, info) {
  const { tx, from, salon } = await getTransport(salonId);
  const s = await getSettings(salonId);
  const sameDay = info.startDate === info.endDate;
  const whenText = sameDay
    ? new Date(info.startDate + 'T00:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })
    : new Date(info.startDate + 'T00:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' }) + ' au ' +
      new Date(info.endDate + 'T00:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

  // Priorité : message ponctuel tapé pour CETTE fermeture précise >
  // modèle personnalisé enregistré dans Notifications email > message
  // par défaut codé en dur.
  const perInstanceMessage = info.customMessage ? String(info.customMessage).trim() : '';
  const tokens = {
    client_name: info.clientName, start_date: whenText, end_date: whenText,
    when: whenText, reason: info.reason || '', salon
  };
  const customSubject = s.email_tpl_closure_subject ? applyTemplate(s.email_tpl_closure_subject, tokens) : '';
  const templateBody = s.email_tpl_closure_body ? applyTemplate(s.email_tpl_closure_body, tokens) : '';

  const defaultBody = `${salon} sera exceptionnellement fermé ${sameDay ? 'le' : 'du'} ${whenText}` +
    (info.reason ? ` (${info.reason})` : '') + `.\n\nMerci de votre compréhension.`;
  const bodyText = perInstanceMessage || templateBody || defaultBody;

  await tx.sendMail({
    from,
    to,
    subject: customSubject || `Fermeture exceptionnelle — ${salon}`,
    text: `Bonjour ${info.clientName},\n\n${bodyText}\n\n${salon}`,
    html: `<p>Bonjour ${h(info.clientName)},</p>` +
          `<p>${h(bodyText).replace(/\n/g, '<br>')}</p>` +
          `<p>${h(salon)}</p>`
  });
}

/**
 * Email libre à un client précis, sujet/message décidés au cas par
 * cas (ex: relance "créneau disponible" via l'assistant IA) - jamais
 * de modèle enregistré ici, c'est un message ponctuel à chaque appel.
 */
async function sendCustomClientEmail(salonId, to, clientName, subject, message) {
  const { tx, from, salon } = await getTransport(salonId);
  await tx.sendMail({
    from,
    to,
    subject,
    text: `Bonjour ${clientName},\n\n${message}\n\n${salon}`,
    html: `<p>Bonjour ${h(clientName)},</p><p>${h(message).replace(/\n/g, '<br>')}</p><p>${h(salon)}</p>`
  });
}

module.exports = {
  sendTurnSoon, sendTest, sendGiftConfirmation, sendGiftUsed, sendGiftTopUp, sendGiftCode, mailReady, sendLoyaltyActivation, sendAppointmentConfirmation, sendGroupAppointmentConfirmation,
  sendAppointmentReminder, sendAppointmentCancelledByAdmin, sendAppointmentRescheduled, sendAppointmentServicesChanged, sendBookingCode,
  sendClientVerificationEmail, sendClientPasswordReset, sendClientSecurityNotice, sendAdminEmailVerification, sendSalonClosureNotice, sendCustomClientEmail, invalidateTransport, emailsPaused, forceSend
};

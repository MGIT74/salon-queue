'use strict';
/**
 * Messages entre les exemplaires de l'app (mode WEB_WORKERS > 1, voir src/cluster/primary.js).
 * Certaines données sont gardées en mémoire dans CHAQUE exemplaire (calcul partagé des écrans, connexion SMTP
 * d'un salon...). Quand une action les change dans un exemplaire, les autres doivent l'apprendre :
 * publish() applique tout de suite le changement ici et le fait relayer aux autres exemplaires.
 * En mode un seul exemplaire (par défaut), publish() ne fait qu'appliquer localement.
 */
const handlers = new Map();   // type -> fonction(payload)

function on(type, fn) { handlers.set(type, fn); }

function apply(type, payload) {
  const fn = handlers.get(type);
  if (fn) { try { fn(payload); } catch (e) { console.error('[cluster] message ' + type + ' : ' + e.message); } }
}

function publish(type, payload) {
  apply(type, payload);
  if (typeof process.send === 'function' && process.connected) {
    try { process.send({ __bus: true, type, payload }); } catch (e) { /* exemplaire en arrêt : sans effet */ }
  }
}

// Messages relayés par le processus principal depuis un AUTRE exemplaire : appliqués ici seulement.
process.on('message', (m) => { if (m && m.__bus) apply(m.type, m.payload); });

module.exports = { on, publish };

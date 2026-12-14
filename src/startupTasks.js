'use strict';
// Le schema de la base est applique a CHAQUE demarrage, AVANT d'accepter des requetes : il est idempotent
// (c'est ce que fait deja le conteneur de production). Sans cela, un redeploiement qui ajoute une colonne
// laissait l'installation de test (PM2) avec du code a jour et une base pas migree tant que quelqu'un ne
// lancait pas scripts/run-migration.sh a la main : erreurs 500 et listes vides. S'il ne peut pas etre applique
// (droits insuffisants...), le serveur demarre quand meme - et le dit clairement dans son journal.
// Puis les reprises de donnees (fidelite). Appele une seule fois (processus principal en mode plusieurs exemplaires).
const { applySchema } = require('../scripts/apply-schema');

module.exports = function startupTasks() {
  return applySchema({ attempts: 3, delayMs: 2000 })
  .then((r) => console.log('[schema] base a jour (' + r.tables + ' tables dans ' + r.database + ')'))
  .catch((e) => console.error('[schema] ATTENTION - schema NON applique automatiquement (' + e.message + '). ' +
    'Des colonnes recentes peuvent manquer : lancez  bash scripts/run-migration.sh  puis redemarrez.'))
  .then(() => require('./lib/loyaltyRules').convertLegacyRewards()
    .then((n) => { if (n) console.log('[fidelite] ' + n + ' ancienne(s) recompense(s) reconvertie(s) en points'); })
    .catch((e) => console.error('[fidelite] reconversion des anciennes recompenses echouee : ' + e.message)))
  .then(() => require('./lib/loyaltyCards').ensureDefaultCards()
    .then((r) => { if (r.created || r.attached) console.log('[fidelite] cartes : ' + r.created + ' carte(s) creee(s), ' + r.attached + ' compte(s) rattache(s)'); })
    .catch((e) => console.error('[fidelite] creation de la premiere carte echouee : ' + e.message)));
};

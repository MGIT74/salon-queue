'use strict';
/**
 * Partage court (1,5 s) d'un calcul entre les écrans d'un MÊME salon.
 * Chaque salon a ~6 écrans (caisse, postes, borne, tableau de bord) qui relisent la même file et la même liste
 * de coiffeurs toutes les 2 à 4 s ; sans partage, le serveur refaisait le même calcul (dizaines de requêtes SQL)
 * pour chacun. Toute écriture du salon (POST/PUT/PATCH/DELETE) vide le partage AVANT et APRÈS son exécution
 * (voir server.js) : un écran ne voit jamais un état plus ancien que la dernière action, au plus 1,5 s pour ce
 * qui change sans action (horloge : temps d'attente).
 */
const TTL_MS = 1500;
const gen = new Map();       // salonId -> numéro de version (augmente à chaque écriture)
const cache = new Map();     // clé -> { until, gen, value }

function bumpLocal(salonId) { gen.set(salonId, (gen.get(salonId) || 0) + 1); }
// Plusieurs exemplaires de l'app : une action traitée par l'un vide aussi le partage des autres (clusterBus).
const bus = require('./clusterBus');
bus.on('readcache:bump', bumpLocal);
function bump(salonId) { bus.publish('readcache:bump', salonId); }
function genOf(salonId) { return gen.get(salonId) || 0; }

/** Renvoie la valeur partagée si elle est encore valable, sinon calcule (une seule fois même si plusieurs écrans
 *  demandent en même temps) et la garde 1,5 s. La valeur est copiée en profondeur à chaque lecture. */
const inflight = new Map();
async function shared(salonId, key, compute) {
  const k = salonId + '|' + key;
  const g = genOf(salonId);
  const hit = cache.get(k);
  if (hit && hit.gen === g && hit.until > Date.now()) return JSON.parse(hit.json);
  const running = inflight.get(k);
  if (running && running.gen === g) return JSON.parse(await running.p);
  const p = (async () => JSON.stringify(await compute()))();
  inflight.set(k, { gen: g, p });
  try {
    const json = await p;
    if (genOf(salonId) === g) cache.set(k, { until: Date.now() + TTL_MS, gen: g, json });
    if (cache.size > 20000) cache.clear();
    return JSON.parse(json);
  } finally {
    if (inflight.get(k) && inflight.get(k).p === p) inflight.delete(k);
  }
}

module.exports = { shared, bump, genOf, TTL_MS };

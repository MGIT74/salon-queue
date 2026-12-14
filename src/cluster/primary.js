'use strict';
/**
 * Mode « plusieurs exemplaires » (WEB_WORKERS = 2, 3...) : Node n'utilise qu'UN processeur par processus ;
 * plusieurs exemplaires de l'app se partagent le même port et donc tous les processeurs du serveur.
 *
 * Le processus principal :
 *  1. applique le schéma de la base et les reprises de données au démarrage, UNE seule fois ;
 *  2. lance les exemplaires ; le premier (CRON_WORKER=1) est le SEUL à exécuter les tâches automatiques
 *     (rappels, minuteur, purge) - sinon les clients recevraient leurs rappels en double ;
 *  3. relaie entre exemplaires les messages de src/lib/clusterBus.js ;
 *  4. relance un exemplaire qui s'arrête (avec le même rôle).
 */
const cluster = require('cluster');

module.exports = function startPrimary(count, startupChain) {
  const roleOf = new Map();   // worker.id -> 'cron' | 'web'
  let stopping = false;

  function fork(role) {
    const w = cluster.fork({ CRON_WORKER: role === 'cron' ? '1' : '0', SKIP_STARTUP: '1' });
    roleOf.set(w.id, role);
    w.on('message', (m) => {
      if (!m || !m.__bus) return;
      Object.values(cluster.workers).forEach((other) => { if (other && other.id !== w.id && other.isConnected()) { try { other.send(m); } catch (e) {} } });
    });
  }

  cluster.on('exit', (w, code, signal) => {
    const role = roleOf.get(w.id) || 'web';
    roleOf.delete(w.id);
    if (stopping) return;
    console.error('[cluster] exemplaire ' + role + ' arrêté (' + (signal || code) + ') - relancé dans 1 s');
    setTimeout(() => fork(role), 1000);
  });
  ['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => {
    stopping = true;
    Object.values(cluster.workers).forEach((w) => w && w.process.kill(sig));
    setTimeout(() => process.exit(0), 8000).unref();
    let left = Object.keys(cluster.workers).length;
    if (!left) process.exit(0);
    cluster.on('exit', () => { left -= 1; if (left <= 0) process.exit(0); });
  }));

  startupChain().then(() => {
    console.log('[cluster] ' + count + ' exemplaires de l\'app (un seul exécute les tâches automatiques)');
    fork('cron');
    for (let i = 1; i < count; i++) fork('web');
  });
};

// Super Admin > Erreurs : « Deadlock found when trying to get lock » sur GET /api/queue (recompute). Le recalcul de
// la file réécrit des positions qui sont recalculées à chaque lecture : un blocage (deadlock / attente de verrou)
// avec une autre écriture au même instant ne doit plus jamais faire échouer l'écran.
// Base locale réelle (salonq) ; les erreurs de verrou sont simulées sur l'UPDATE de la file.
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1'; process.env.DB_USER = process.env.DB_USER || 'sq';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'sqpass'; process.env.DB_NAME = process.env.DB_NAME || 'salonq';
const { execSync } = require('child_process');
const sql = (q) => execSync(`mariadb -uroot salonq -N -e "${q.replace(/"/g, '\\"')}"`).toString().trim();
const db = require('../../src/db');
const { recompute } = require('../../src/lib/queueMath');
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n + (x ? '  [' + x + ']' : '')); };

(async () => {
  sql("DELETE FROM queue WHERE id LIKE 't202-%'; INSERT INTO queue (id,salon_id,client_name,barber_id,status,total_price_cents,checkin_at,queue_position) VALUES ('t202-a','s1','A','b1','waiting',2000,UTC_TIMESTAMP(),99),('t202-b','s1','B','b1','waiting',2000,UTC_TIMESTAMP() + INTERVAL 1 SECOND,98)");
  const orig = db.pool.query.bind(db.pool);
  let fails = 0, updates = 0;
  const mode = { code: 'ER_LOCK_DEADLOCK', times: 0 };
  db.pool.query = function (q, p) {
    if (typeof q === 'string' && /^\s*UPDATE queue SET queue_position/.test(q)) {
      updates++;
      if (fails < mode.times) { fails++; const e = new Error('Deadlock found when trying to get lock; try restarting transaction'); e.code = mode.code; return Promise.reject(e); }
    }
    return orig(q, p);
  };
  const warn = console.warn; let warned = 0; console.warn = () => { warned++; };

  mode.times = 1; fails = 0; updates = 0;
  let err = null; try { await recompute('s1'); } catch (e) { err = e; }
  check('un deadlock : réessayé, aucune erreur, position écrite', !err && fails === 1 && Number(sql("SELECT queue_position FROM queue WHERE id='t202-a'")) !== 99, err && err.message);

  sql("UPDATE queue SET queue_position = 97 WHERE id LIKE 't202-%'");
  mode.times = 1000; mode.code = 'ER_LOCK_WAIT_TIMEOUT'; fails = 0; updates = 0; warned = 0;
  err = null; try { await recompute('s1'); } catch (e) { err = e; }
  check('verrou qui persiste : 2 essais par ligne puis on passe, sans erreur', !err && updates >= 4 && warned >= 2, err && err.message);

  mode.times = 1; mode.code = 'ER_NO_SUCH_TABLE'; fails = 0;
  err = null; try { await recompute('s1'); } catch (e) { err = e; }
  check('une vraie erreur (pas un verrou) remonte toujours', err && err.code === 'ER_NO_SUCH_TABLE');

  console.warn = warn; db.pool.query = orig;
  sql("DELETE FROM queue WHERE id LIKE 't202-%'");
  console.log(`\n${pass} OK, ${fail} ECHEC`);
  await db.pool.end().catch(() => {});
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

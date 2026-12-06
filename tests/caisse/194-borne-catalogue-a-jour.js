// Borne : une prestation modifiée dans l'admin (nom, prix, durée, image, ajout, archivage) n'apparaissait qu'au
// redémarrage de la borne (catalogue chargé une seule fois). Maintenant rechargé à chaque retour à l'écran
// d'accueil et toutes les 5 min tant que la borne attend - jamais pendant qu'un client choisit.
const fs = require('fs'), path = require('path');
const k = fs.readFileSync(path.join(__dirname, '../../public/kiosk.html'), 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { (ok ? pass++ : fail++); console.log((ok ? '  OK   ' : '  ECHEC') + ' ' + n); };
check('retour à l\'accueil (entre deux clients) -> catalogue rechargé', /function showIdleScreen\(\) \{[\s\S]{0,250}reloadCatalogQuietly\(\);\s*\}/.test(k));
check('rechargement = catalogue + coiffeurs, erreur réseau silencieuse', /function reloadCatalogQuietly\(\) \{[\s\S]{0,200}loadCatalog\(\)\.then\(refresh\)\.catch\(function \(\) \{\}\)/.test(k));
check('pas deux rechargements en même temps', /if \(catalogReloading\) return;/.test(k));
check('toutes les 5 min, seulement si l\'écran d\'accueil est affiché', /CATALOG_RELOAD_MS = 5 \* 60 \* 1000/.test(k) && /if \(!document\.getElementById\('idle-screen'\)\.classList\.contains\('off'\)\) reloadCatalogQuietly\(\);/.test(k));
console.log(`\n${pass} OK, ${fail} ECHEC`);
process.exit(fail ? 1 : 0);

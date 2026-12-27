const path = require('path');
const fs = require('fs');
const os = require('os');
const dotenv = require('dotenv');

// xCloud réécrit le .env du dépôt à chaque déploiement ET injecte ses
// propres variables via PM2/ecosystem.config.cjs directement dans
// process.env avant même le démarrage de l'app. dotenv.config() classique
// ne remplace jamais une variable déjà définie — donc ces valeurs
// (fausses) gagnaient toujours. On force ici explicitement les valeurs
// d'un fichier externe (hors du dossier du site, jamais touché par les
// déploiements), qui doit donc toujours avoir le dernier mot.
const externalEnvPath = path.join(os.homedir(), '.env.salon-queue');
if (fs.existsSync(externalEnvPath)) {
  const forced = dotenv.parse(fs.readFileSync(externalEnvPath));
  Object.keys(forced).forEach((k) => { process.env[k] = forced[k]; });
}
dotenv.config(); // .env du dépôt, ne comble que ce qui manque encore

// Plusieurs exemplaires (WEB_WORKERS, 1 par défaut) : voir src/cluster/primary.js. Le processus principal
// prépare la base puis lance les exemplaires ; lui-même ne sert aucune requête.
const cluster = require('cluster');
const WEB_WORKERS = Math.max(1, Math.min(8, parseInt(String(process.env.WEB_WORKERS || '1').trim(), 10) || 1));
if (WEB_WORKERS > 1 && cluster.isPrimary) {
  require('./src/cluster/primary')(WEB_WORKERS, () => require('./src/startupTasks')());
  return;   // (module CommonJS : arrête ici le processus principal)
}
const express = require('express');

const queueRoutes = require('./src/routes/queue');
const { router: appointmentRoutes } = require('./src/routes/appointments');
const catalogRoutes = require('./src/routes/catalog');
const salesRoutes = require('./src/routes/sales');
const barberRoutes = require('./src/routes/barbers');
const settingsRoutes = require('./src/routes/settings');
const salonCalendarRoutes = require('./src/routes/salonCalendar');
const aiChatRoutes = require('./src/routes/aiChat');
const salonRoutes = require('./src/routes/salons');
const directoryRoutes = require('./src/routes/directory');
const automationRoutes = require('./src/routes/automation');
const ownerRoutes = require('./src/routes/owner');
const signupRoutes = require('./src/routes/signup');
const { signupEnabled } = require('./src/lib/config');
const clientAuthRoutes = require('./src/routes/clientAuth');
const { requireExplicitSalon } = require('./src/middleware/requireSalon');
const tpeRoutes = require('./src/routes/tpe');
const barberCreditRoutes = require('./src/routes/barberCredit');
const requireAdmin = require('./src/middleware/auth');
const resolveSalon = require('./src/middleware/resolveSalon');
const { startNotifyJob } = require('./src/cron/notify');
const { startPurgeJob } = require('./src/cron/purge');
const { loginRateLimiter } = require('./src/middleware/rateLimiter');

const app = express();
const PORT = Number((process.env.PORT || '3000').toString().replace(/[\r\n]+$/, '').trim());

// En-têtes de sécurité de base, appliqués à toutes les réponses :
// - X-Frame-Options / frame-ancestors : empêche l'embed du dashboard
//   dans un iframe tiers (clickjacking, qui pourrait faire valider un
//   encaissement en superposant un bouton invisible).
// - X-Content-Type-Options : interdit le "sniffing" MIME par le
//   navigateur (un fichier uploadé ne peut pas être réinterprété en JS).
// - Referrer-Policy : ne divulgue jamais l'URL complète (qui peut
//   contenir ?salon=... ou d'anciens paramètres sensibles) vers des
//   sites tiers (polices, images externes...).
// - CSP : blocage par défaut des scripts/frames/objets externes. Le
//   front n'utilise que des scripts inline et des data:/self, la
//   directive reste donc souple sur les styles/img mais stricte sur
//   les scripts et les connexions.
// Exception : rdv.html peut être affichée dans un iframe de NOTRE domaine seulement (« RDV pour plusieurs
// personnes » ouvert depuis le dashboard, la caisse et Mon poste). Les sites tiers restent bloqués.
function securityHeaders(req, res, next) {
  const sameOriginFrame = req.path === '/rdv.html';
  res.setHeader('X-Frame-Options', sameOriginFrame ? 'SAMEORIGIN' : 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Application métier : demander aux moteurs de recherche de ne rien indexer.
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors " + (sameOriginFrame ? "'self'" : "'none'") + "; base-uri 'self'; form-action 'self'"
  );
  next();
}
app.use(securityHeaders);

// Nécessaire derrière un reverse proxy (nginx) pour que req.ip reflète
// la vraie IP du client (via X-Forwarded-For) plutôt que celle du
// proxy - indispensable pour que le limiteur de tentatives de
// connexion cible la bonne IP.
app.set('trust proxy', 1);

app.use(express.json({ limit: '5mb' })); // limite relevée pour les photos de coiffeurs (base64)
// Les pages HTML ne doivent jamais rester en cache trop longtemps (le mode
// "ajouté à l'écran d'accueil" sur iOS est particulièrement collant) - le
// navigateur doit toujours revalider auprès du serveur avant d'afficher une
// version potentiellement obsolète. app.css/app.js gardent un cache normal,
// mais portent un paramètre ?v= mis à jour à chaque changement notable pour
// forcer un rechargement même sans purge manuelle.
// Tablette des coiffeurs (« agenda ») : la page caisse en mode Agenda + Timer seulement (ni caisse ni clôture).
app.get('/agenda.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'caisse.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
}));

// Admin : chaque menu a sa propre adresse (/admin, /admin/rendez-vous, /admin/reglages...) - c'est la meme page
// (dashboard.html), qui ouvre le menu de l'adresse. dashboard.html reste accessible (anciens liens, emails).
app.get(/^\/admin(\/[a-z-]*)?\/?$/, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// Gestion des salons (super admin) — jamais scopée à un salon particulier,
// donc montée AVANT resolveSalon.
app.use('/api/super', salonRoutes);
// Annuaire public des salons (app mobile) — pas de salon précis, donc AVANT resolveSalon.
app.use('/api/directory', directoryRoutes);
app.use('/api/automation', automationRoutes);
// Carte de fidélité dans le téléphone : images et liens publics, sans salon dans l'adresse.
app.use('/api/wallet', require('./src/routes/wallet'));

// Inscription d'un nouveau propriétaire de salon : crée son propre salon,
// donc ne peut pas dépendre d'un salon déjà résolu.
app.use('/api/signup', signupRoutes);

// Toutes les routes ci-dessous sont scopées au salon résolu depuis
// l'en-tête X-Salon-Slug (ou le salon par défaut si absent).
app.use('/api', resolveSalon);
// Toute écriture d'un salon vide le calcul partagé de ses écrans (src/lib/readCache.js), avant et après exécution.
const readCache = require('./src/lib/readCache');
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.salon) {
    const id = req.salon.id;
    readCache.bump(id);
    res.on('finish', () => readCache.bump(id));
  }
  next();
});
app.use('/api/queue', requireExplicitSalon, queueRoutes);
app.use('/api/appointments', appointmentRoutes);
app.use('/api/catalog', catalogRoutes);
app.use('/api/sales', salesRoutes);
app.use('/api/barbers', requireExplicitSalon, barberRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/salon-calendar', salonCalendarRoutes);
app.use('/api/ai-chat', aiChatRoutes);
app.use('/api/owner', ownerRoutes);
app.use('/api/client-auth', requireExplicitSalon, clientAuthRoutes);
app.use('/api/tpe', tpeRoutes);
app.use('/api/barber-credit', requireExplicitSalon, barberCreditRoutes);

// Vérification du mot de passe depuis l'écran de connexion du dashboard
app.post('/api/login', loginRateLimiter('admin-login'), requireAdmin, (req, res) => res.json({ ok: true }));

app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

// Raccourcis de navigation
app.get('/', (req, res) => res.redirect('/dashboard.html'));

// Schéma de la base + reprises de données : une seule fois au démarrage (src/startupTasks.js). En mode plusieurs
// exemplaires, c'est le processus principal qui s'en charge (SKIP_STARTUP=1 pour les exemplaires).
if (process.env.SKIP_STARTUP === '1') startServer();
else require('./src/startupTasks')().then(startServer);

function startServer() {
app.listen(PORT, () => {
  console.log('Serveur démarré sur le port ' + PORT);
  // Rappel dans les journaux : sur l'installation d'un client unique, l'inscription
  // publique doit être FERMÉE (SIGNUP_ENABLED=false) - un oubli se voit ici.
  console.log('[config] Inscription publique de salons : ' + (signupEnabled()
    ? 'OUVERTE (SIGNUP_ENABLED absent ou vrai)'
    : 'FERMEE (SIGNUP_ENABLED=false)'));
  // Tâches automatiques : dans UN seul exemplaire (CRON_WORKER=0 pour les autres, voir src/cluster/primary.js).
  if (process.env.CRON_WORKER !== '0') {
    startNotifyJob();
    startPurgeJob();
    require('./src/lib/wallet').startWalletSync();
  }
});
}

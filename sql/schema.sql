-- ============================================================
--  Salon — file d'attente temps réel — schéma MySQL (multi-salon)
--  À exécuter une fois sur une base VIERGE.
--  Pour migrer une base existante (deploiement mono-salon precedent),
--  voir sql/migration-multi-salon.sql a la place.
-- ============================================================

CREATE TABLE IF NOT EXISTS owners (
  id CHAR(36) PRIMARY KEY,
  name VARCHAR(255) NULL,
  email VARCHAR(255) UNIQUE NULL,
  phone VARCHAR(30) NULL,
  password_hash VARCHAR(255) NULL,
  admin_password VARCHAR(255) NULL,
  reset_token VARCHAR(64) NULL,
  reset_token_expires DATETIME NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS salons (
  id CHAR(36) PRIMARY KEY,
  owner_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(80) NOT NULL UNIQUE,
  admin_password VARCHAR(255) NULL,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Le propriétaire et le salon par défaut : sert de secours quand une page
-- est ouverte sans ?salon=... dans l'URL (rétro-compatibilité avec les
-- bornes déjà configurées avant l'ajout du multi-salon).
-- UNIQUEMENT sur une base VIERGE (aucun proprietaire) : @fresh est calcule UNE fois, avant toute creation. Avant, la
-- condition etait "aucun salon par defaut" : or ce schema est rejoue a CHAQUE demarrage, donc supprimer l'enseigne
-- qui possede ce salon faisait REAPPARAITRE un proprietaire "Le Salon" avec le mot de passe connu 'change-moi' au
-- prochain demarrage ; et, s'il restait d'autres enseignes, le nouveau salon etait rattache a l'une d'elles.
-- Une instance deja en service (au moins un proprietaire) ne recoit donc plus jamais ce salon d'attente.
SET @fresh := (SELECT COUNT(*) = 0 FROM owners);

INSERT INTO owners (id, name, admin_password)
SELECT UUID(), 'Le Salon', 'change-moi'
WHERE @fresh = 1;

SET @seed_owner_id = (SELECT id FROM owners ORDER BY created_at DESC LIMIT 1);

INSERT INTO salons (id, owner_id, name, slug, is_default)
SELECT UUID(), @seed_owner_id, 'Le Salon', 'le-salon', 1
WHERE @fresh = 1;

CREATE TABLE IF NOT EXISTS barbers (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  pin_code VARCHAR(10) NULL,
  photo_url LONGTEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  UNIQUE KEY uniq_salon_pin (salon_id, pin_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- weekday : 0 = dimanche ... 6 = samedi (comme Date.getDay() en JS)
CREATE TABLE IF NOT EXISTS barber_schedules (
  id CHAR(36) PRIMARY KEY,
  barber_id CHAR(36) NOT NULL,
  weekday TINYINT NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  UNIQUE KEY uniq_barber_day (barber_id, weekday),
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Congés / absences ponctuelles (distinct des horaires hebdomadaires
-- récurrents) : une période où le coiffeur ne travaille pas du tout.
CREATE TABLE IF NOT EXISTS barber_leaves (
  id CHAR(36) PRIMARY KEY,
  barber_id CHAR(36) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  note VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Jours « sans RDV » d'un coiffeur (calendrier de l'onglet Congés) : ces jours-là il n'est plus reservable
-- et apparait a la borne. Meme structure que barber_leaves (plages, repetition annuelle).
CREATE TABLE IF NOT EXISTS barber_walkin_days (
  id CHAR(36) PRIMARY KEY,
  barber_id CHAR(36) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  note VARCHAR(255) NULL,
  repeat_yearly TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bwd_barber (barber_id, start_date, end_date),
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Congé qui se répète chaque année (calendrier annuel des congés).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_leaves' AND column_name = 'repeat_yearly');
SET @sql := IF(@c = 0, 'ALTER TABLE barber_leaves ADD COLUMN repeat_yearly TINYINT(1) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Par défaut, un coiffeur fait TOUTES les prestations/suppléments du
-- salon. Ces tables ne listent que les EXCLUSIONS explicites (opt-out),
-- pour qu'un nouveau coiffeur ne se retrouve jamais "sans rien à faire"
-- tant que personne n'a rien configuré.
CREATE TABLE IF NOT EXISTS barber_service_exclusions (
  barber_id CHAR(36) NOT NULL,
  service_id VARCHAR(60) NOT NULL,
  PRIMARY KEY (barber_id, service_id),
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS barber_extra_exclusions (
  barber_id CHAR(36) NOT NULL,
  extra_id VARCHAR(60) NOT NULL,
  PRIMARY KEY (barber_id, extra_id),
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS services (
  id VARCHAR(60) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  duration_min INT NOT NULL DEFAULT 30,
  price_cents INT NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS extras (
  id VARCHAR(60) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  duration_min INT NOT NULL DEFAULT 0,
  price_cents INT NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS queue (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  client_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(50) NULL,
  service_id VARCHAR(60) NULL,
  barber_id CHAR(36) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'waiting',
  checkin_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  start_at DATETIME NULL,
  end_at DATETIME NULL,
  queue_position INT NULL,
  estimated_wait_min INT NULL,
  total_duration_min INT NULL,
  total_price_cents INT NULL,
  notified TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS queue_extras (
  queue_id CHAR(36) NOT NULL,
  extra_id VARCHAR(60) NOT NULL,
  PRIMARY KEY (queue_id, extra_id),
  FOREIGN KEY (queue_id) REFERENCES queue(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- CREATE INDEX IF NOT EXISTS n'existe pas en syntaxe MySQL standard
-- (extension propre à MariaDB) - on vérifie via information_schema et
-- on n'exécute la création que si l'index n'existe pas déjà, pour que
-- ce script reste rejouable sans erreur sur MySQL comme sur MariaDB.
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_status');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_status ON queue(status)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_checkin');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_checkin ON queue(checkin_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_salon');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_salon ON queue(salon_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS settings (
  salon_id CHAR(36) NOT NULL,
  `key` VARCHAR(100) NOT NULL,
  value LONGTEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (salon_id, `key`),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Réglages globaux de la plateforme (pas liés à un salon en particulier),
-- ex: SMTP utilisé pour les emails envoyés par la plateforme elle-même
-- (réinitialisation de mot de passe...), distinct du SMTP par salon.
CREATE TABLE IF NOT EXISTS platform_settings (
  `key` VARCHAR(100) PRIMARY KEY,
  value LONGTEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- Données de départ pour le salon par défaut ----------
-- Premiere installation SEULEMENT (@fresh, calcule plus haut). Avant, elles etaient re-inserees a chaque demarrage des
-- que le salon par defaut n'avait plus de prestation (ou de supplement) : supprimer tous les supplements d'un salon les
-- faisait revenir au deploiement suivant. Et sans salon par defaut (@default_salon_id NULL), ces insertions faisaient
-- echouer tout le demarrage.
SET @default_salon_id = (SELECT id FROM salons WHERE is_default = 1 LIMIT 1);

INSERT INTO services (id, salon_id, name, duration_min, price_cents, sort_order)
SELECT UUID(), @default_salon_id, v.name, v.duration_min, v.price_cents, v.sort_order
FROM (
  SELECT 'Coupe' AS name, 30 AS duration_min, 2000 AS price_cents, 1 AS sort_order
  UNION ALL SELECT 'Barbe', 15, 1200, 2
  UNION ALL SELECT 'Coupe et barbe', 45, 2800, 3
  UNION ALL SELECT 'Coupe enfant', 20, 1500, 4
) v
WHERE @fresh = 1 AND @default_salon_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM services WHERE salon_id = @default_salon_id);

INSERT INTO extras (id, salon_id, name, duration_min, price_cents, sort_order)
SELECT UUID(), @default_salon_id, v.name, v.duration_min, v.price_cents, v.sort_order
FROM (
  SELECT 'Shampooing' AS name, 5 AS duration_min, 300 AS price_cents, 1 AS sort_order
  UNION ALL SELECT 'Serviette chaude', 10, 800, 2
  UNION ALL SELECT 'Contour / traçage', 5, 500, 3
  UNION ALL SELECT 'Dégradé américain', 10, 500, 4
  UNION ALL SELECT 'Coloration', 25, 2000, 5
  UNION ALL SELECT 'Soin barbe à l''huile', 10, 1000, 6
) v
WHERE @fresh = 1 AND @default_salon_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM extras WHERE salon_id = @default_salon_id);

INSERT INTO settings (salon_id, `key`, value)
SELECT @default_salon_id, v.k, v.val FROM (
  SELECT 'notify_before_min' AS k, '30' AS val
  UNION ALL SELECT 'salon_name', 'Le Salon'
  UNION ALL SELECT 'smtp_host', ''
  UNION ALL SELECT 'smtp_port', '587'
  UNION ALL SELECT 'smtp_user', ''
  UNION ALL SELECT 'smtp_pass', ''
  UNION ALL SELECT 'smtp_from', ''
) v
WHERE @fresh = 1 AND @default_salon_id IS NOT NULL
ON DUPLICATE KEY UPDATE `key` = VALUES(`key`);

-- Notes sur un client (préférences, habitudes...), pour qu'un coiffeur
-- retrouve l'info la prochaine fois que ce client revient. Rattachées
-- par une clé calculée (email, sinon téléphone, sinon nom) plutôt qu'à
-- une fiche client dédiée — il n'en existe pas dans ce modèle de données.
CREATE TABLE IF NOT EXISTS client_notes (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  client_key VARCHAR(255) NOT NULL,
  note TEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_salon_client (salon_id, client_key),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Prix personnalisé d'un coiffeur pour une prestation/un supplément
-- précis, qui remplace le prix par défaut du catalogue quand défini.
-- Pas de ligne = ce coiffeur applique le tarif par défaut.
CREATE TABLE IF NOT EXISTS barber_service_prices (
  barber_id CHAR(36) NOT NULL,
  service_id VARCHAR(60) NOT NULL,
  price_cents INT NOT NULL,
  PRIMARY KEY (barber_id, service_id),
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE,
  FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS barber_extra_prices (
  barber_id CHAR(36) NOT NULL,
  extra_id VARCHAR(60) NOT NULL,
  price_cents INT NOT NULL,
  PRIMARY KEY (barber_id, extra_id),
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE,
  FOREIGN KEY (extra_id) REFERENCES extras(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Ajout de la durée personnalisée aux tarifs par coiffeur (prix ET durée
-- deviennent chacun optionnels indépendamment - une ligne peut ne
-- personnaliser que l'un des deux).
ALTER TABLE barber_service_prices MODIFY price_cents INT NULL;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_service_prices' AND column_name = 'duration_min');
SET @sql := IF(@c = 0, "ALTER TABLE barber_service_prices ADD COLUMN duration_min INT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
ALTER TABLE barber_extra_prices MODIFY price_cents INT NULL;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_extra_prices' AND column_name = 'duration_min');
SET @sql := IF(@c = 0, "ALTER TABLE barber_extra_prices ADD COLUMN duration_min INT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Vérification email à l'inscription : le compte reste marqué comme
-- non vérifié tant que le lien envoyé par email n'a pas été cliqué.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'email_verified');
SET @sql := IF(@c = 0, "ALTER TABLE owners ADD COLUMN email_verified TINYINT(1) NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'verify_token');
SET @sql := IF(@c = 0, "ALTER TABLE owners ADD COLUMN verify_token VARCHAR(64) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'verify_token_expires');
SET @sql := IF(@c = 0, "ALTER TABLE owners ADD COLUMN verify_token_expires DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
-- Important : les comptes déjà créés avant cette fonctionnalité n'ont
-- jamais eu à confirmer quoi que ce soit - on les marque vérifiés pour
-- ne pas les bloquer soudainement à la connexion.
UPDATE owners SET email_verified = 1 WHERE verify_token IS NULL AND verify_token_expires IS NULL;

-- Catalogue de PRODUITS vendus en caisse (boissons, shampoings a
-- emporter, etc.) - distinct des prestations/supplements car sans duree.
CREATE TABLE IF NOT EXISTS products (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  price_cents INT NOT NULL,
  category VARCHAR(100) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  stock_enabled TINYINT(1) NOT NULL DEFAULT 0,
  stock_quantity INT NOT NULL DEFAULT 0,
  barcode VARCHAR(64) NULL,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  UNIQUE KEY uniq_salon_barcode (salon_id, barcode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Une vente en caisse (independante de la file d'attente) : qui l'a
-- faite, comment elle a ete payee, pour quel montant total.
CREATE TABLE IF NOT EXISTS sales (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  barber_id CHAR(36) NULL,
  payment_method VARCHAR(30) NOT NULL,
  total_price_cents INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Chaque ligne d'une vente. Le nom et le prix sont "photographies" au
-- moment de la vente (item_name/unit_price_cents), pour que l'historique
-- reste correct meme si le catalogue change ensuite.
CREATE TABLE IF NOT EXISTS sale_items (
  id CHAR(36) PRIMARY KEY,
  sale_id CHAR(36) NOT NULL,
  item_type VARCHAR(20) NOT NULL,
  item_id VARCHAR(60) NULL,
  item_name VARCHAR(255) NOT NULL,
  unit_price_cents INT NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Une coupe terminee ('done') reste en attente d'encaissement tant que
-- paid_at est NULL - c'est la caisse qui la marque payee.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'paid_at');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN paid_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Un encaissement peut etre "mis de cote" (client parti chercher sa
-- carte, urgence...) sans etre perdu ni bloquer le suivant.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'payment_deferred_at');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN payment_deferred_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Bon cadeau : achete d'avance pour un beneficiaire precis, reconnu
-- automatiquement quand celui-ci passe par le chemin normal (kiosk ->
-- file -> caisse). L'argent est deja compte a l'achat (sale_id lie a
-- la vente d'origine) - l'utilisation ne recree jamais une 2e vente.
CREATE TABLE IF NOT EXISTS gift_cards (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  sale_id CHAR(36) NOT NULL,
  recipient_name VARCHAR(255) NOT NULL,
  recipient_phone VARCHAR(50) NOT NULL,
  recipient_email VARCHAR(255) NOT NULL,
  amount_cents INT NOT NULL,
  used_at DATETIME NULL,
  used_queue_id CHAR(36) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Fidelite : 1 point par passage PAYE (peu importe le salon de
-- l'enseigne, cumule au niveau du PROPRIETAIRE). Tous les 10 points,
-- une recompense s'ajoute au compteur - utilisable a partir du
-- PROCHAIN passage (pas celui qui vient de faire atteindre 10).
CREATE TABLE IF NOT EXISTS loyalty_accounts (
  id CHAR(36) PRIMARY KEY,
  owner_id CHAR(36) NOT NULL,
  client_key VARCHAR(255) NOT NULL,
  client_name VARCHAR(255) NOT NULL,
  points INT NOT NULL DEFAULT 0,
  rewards_available INT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_owner_client (owner_id, client_key),
  FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Detail des articles compris dans un bon cadeau (pas seulement le
-- montant total), pour que le coiffeur sache exactement quoi remettre
-- au beneficiaire au moment d'utiliser le cadeau (ex: un produit
-- achete en plus de la coupe, que le kiosk ne connait pas).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'gift_cards' AND column_name = 'items_json');
SET @sql := IF(@c = 0, "ALTER TABLE gift_cards ADD COLUMN items_json TEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Code court a saisir par le beneficiaire (kiosk, futur systeme de
-- rendez-vous en ligne) - plus pratique a taper qu'un identifiant
-- technique. Nullable pour les cadeaux crees avant cette fonctionnalite.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'gift_cards' AND column_name = 'code');
SET @sql := IF(@c = 0, "ALTER TABLE gift_cards ADD COLUMN code VARCHAR(12) NULL UNIQUE", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Reglages marketing (fidelite) au niveau de l'ENSEIGNE (owner_id),
-- pas du salon - coherent avec le cumul des points deja fait par
-- enseigne. Valeurs par defaut = comportement actuel (seuil 10,
-- -50% prestation, -20% produit).
CREATE TABLE IF NOT EXISTS owner_settings (
  owner_id CHAR(36) NOT NULL,
  `key` VARCHAR(100) NOT NULL,
  value TEXT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_id, `key`),
  FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- La fidelite ne se declenche plus automatiquement : le coiffeur doit
-- explicitement activer la carte avec l'accord du client (email
-- requis pour la confirmation). Tant que activated_at est NULL, ce
-- client n'accumule aucun point, meme s'il revient plusieurs fois.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND column_name = 'activated_at');
SET @sql := IF(@c = 0, "ALTER TABLE loyalty_accounts ADD COLUMN activated_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND column_name = 'recipient_email');
SET @sql := IF(@c = 0, "ALTER TABLE loyalty_accounts ADD COLUMN recipient_email VARCHAR(255) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Photo personnalisable pour chaque prestation/supplement/produit,
-- affichee sur le kiosk et en caisse a la place de l'icone par
-- defaut - meme mecanique que les photos de coiffeurs (data URL,
-- redimensionnee/recadree cote navigateur avant envoi).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'services' AND column_name = 'image_url');
SET @sql := IF(@c = 0, "ALTER TABLE services ADD COLUMN image_url LONGTEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'extras' AND column_name = 'image_url');
SET @sql := IF(@c = 0, "ALTER TABLE extras ADD COLUMN image_url LONGTEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'image_url');
SET @sql := IF(@c = 0, "ALTER TABLE products ADD COLUMN image_url LONGTEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Cloture de caisse : fige une periode de ventes (depuis la
-- precedente cloture, ou depuis le debut si jamais fait), avec le
-- detail par mode de paiement pour pouvoir reconcilier. Une fois
-- creee, la periode est consideree "close" - les ventes suivantes
-- constituent une nouvelle periode ouverte.
CREATE TABLE IF NOT EXISTS cash_closings (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  period_start DATETIME NULL,
  period_end DATETIME NOT NULL,
  total_cents INT NOT NULL,
  sales_count INT NOT NULL,
  breakdown_json TEXT NULL,
  closed_by VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Coiffeur qui accepte les rendez-vous en ligne (en plus ou a la
-- place du sans-rdv). Un coiffeur "non" n'apparait jamais dans le
-- formulaire de reservation en ligne.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barbers' AND column_name = 'accepts_appointments');
SET @sql := IF(@c = 0, "ALTER TABLE barbers ADD COLUMN accepts_appointments TINYINT(1) NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Rendez-vous pris en ligne. Reste dans cette table jusqu'a ce qu'il
-- soit "promu" (transforme en vraie entree de file le jour meme) -
-- promoted_queue_id garde le lien vers cette entree une fois cree.
CREATE TABLE IF NOT EXISTS appointments (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  barber_id CHAR(36) NULL,
  client_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(50) NULL,
  service_id VARCHAR(60) NOT NULL,
  scheduled_at DATETIME NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'confirmed',
  cancel_token VARCHAR(64) NULL,
  promoted_queue_id CHAR(36) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE SET NULL,
  FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS appointment_extras (
  appointment_id CHAR(36) NOT NULL,
  extra_id VARCHAR(60) NOT NULL,
  PRIMARY KEY (appointment_id, extra_id),
  FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE CASCADE,
  FOREIGN KEY (extra_id) REFERENCES extras(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Marque une entree de file comme venant d'un RDV (pas d'un check-in
-- kiosk classique) - permet a l'interface de savoir qu'il faut griser
-- "Commencer" tant que l'heure prevue n'est pas encore arrivee.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'is_appointment');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN is_appointment TINYINT(1) NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Origine de l'entrée d'agenda : 'online' = pris en ligne via rdv.html,
-- 'walkin' = client arrivé sans RDV, synchronisé depuis le check-in
-- kiosk. Sert uniquement à l'affichage (badge dans le calendrier).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'source');
SET @sql := IF(@c = 0, "ALTER TABLE appointments ADD COLUMN source VARCHAR(20) NOT NULL DEFAULT 'online'", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Rattrapage pour les rendez-vous déjà en base avant l'ajout de cette
-- colonne : ils ont tous hérité de la valeur par défaut 'online',
-- walk-ins compris. Un vrai RDV pris en ligne a TOUJOURS un
-- cancel_token (généré à la réservation, pour le lien d'annulation
-- envoyé par email) ; une entrée synchronisée depuis le check-in
-- kiosk n'en a jamais — distinction fiable, sans ambiguïté, quelle que
-- soit la date de création de la ligne.
UPDATE appointments SET source = 'walkin' WHERE cancel_token IS NULL;

-- Coiffeur exclu du kiosk (visible uniquement sur le formulaire de
-- rendez-vous en ligne). A l'inverse, accepts_appointments=0 exclut
-- deja du formulaire en ligne (visible uniquement sur le kiosk).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barbers' AND column_name = 'kiosk_hidden');
SET @sql := IF(@c = 0, "ALTER TABLE barbers ADD COLUMN kiosk_hidden TINYINT(1) NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Le mode "disponible partout sans l'avoir choisi" (accepts_appointments=1
-- ET kiosk_hidden=0 en même temps, l'ancien réglage par défaut) est
-- retiré : un coiffeur doit désormais choisir explicitement un seul
-- mode (RDV en ligne OU sans rendez-vous). Les coiffeurs qui se
-- trouvaient dans cet état ambigu basculent en "masqué partout"
-- (accepts_appointments=0, kiosk_hidden=1) jusqu'à ce qu'un mode soit
-- choisi - décision confirmée explicitement, pas un effet de bord.
UPDATE barbers SET accepts_appointments = 0, kiosk_hidden = 1 WHERE accepts_appointments = 1 AND kiosk_hidden = 0;

-- Pauses (ex: déjeuner) : comme barber_schedules, mais plusieurs pauses
-- possibles par jour. Bloquent à la fois les RDV en ligne (dans
-- computeSlotsForBarber) ET la disponibilité au kiosk (on_break_now).
CREATE TABLE IF NOT EXISTS barber_breaks (
  id CHAR(36) PRIMARY KEY,
  barber_id CHAR(36) NOT NULL,
  weekday TINYINT NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'barber_breaks' AND index_name = 'idx_barber_breaks_barber_day');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_barber_breaks_barber_day ON barber_breaks(barber_id, weekday)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Compte client (espace "compte.html") : rattaché à l'ENSEIGNE
-- (owner_id), pas à un salon précis - même logique que les points de
-- fidélité (loyalty_accounts), un client va parfois dans un salon,
-- parfois dans un autre du même propriétaire.
CREATE TABLE IF NOT EXISTS clients (
  id CHAR(36) PRIMARY KEY,
  owner_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  phone VARCHAR(50) NULL,
  password_hash VARCHAR(255) NOT NULL,
  email_verified TINYINT(1) NOT NULL DEFAULT 0,
  verify_token VARCHAR(64) NULL,
  verify_token_expires DATETIME NULL,
  reset_token VARCHAR(64) NULL,
  reset_token_expires DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_owner_client_email (owner_id, email),
  FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Jeton de session du compte client (porté par le navigateur via
-- X-Client-Token), volontairement simple - pas de JWT, juste un jeton
-- aléatoire opaque comme le reste du projet (cf. impersonation.js).
CREATE TABLE IF NOT EXISTS client_sessions (
  token VARCHAR(64) PRIMARY KEY,
  client_id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'client_sessions' AND index_name = 'idx_client_sessions_client');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_client_sessions_client ON client_sessions(client_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Note que le CLIENT ajoute lui-même à SON rendez-vous au moment de la
-- réservation (allergie, préférence...) - distincte de la note privée
-- que le coiffeur écrit sur la fiche client (client_notes), qui reste
-- inchangée. Visible des deux côtés : dans le détail dépliable du RDV
-- côté client (compte.html) et dans le tiroir client de l'agenda côté
-- admin (dashboard.html).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'client_note');
SET @sql := IF(@c = 0, "ALTER TABLE appointments ADD COLUMN client_note VARCHAR(500) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Rappel par email envoyé N minutes avant l'heure du RDV (réglage
-- notify_before_min), mécanisme SÉPARÉ du "votre tour approche" de la
-- file d'attente physique (qui reste basé sur estimated_wait_min, une
-- estimation dynamique de position en file - inadaptée à un rappel
-- avant un horaire fixé à l'avance).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'reminder_sent');
SET @sql := IF(@c = 0, "ALTER TABLE appointments ADD COLUMN reminder_sent TINYINT(1) NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Changement de modèle demandé explicitement (pour l'instant) : la
-- fidélité et les comptes client passent de "partagés pour toute
-- l'enseigne" (owner_id) à "propres à chaque salon" (salon_id) - un
-- client qui va dans un 2e salon de la même enseigne y suit le
-- parcours naturel (nouveau compte, nouvelle carte), sans lien avec
-- son historique dans le 1er salon.
--
-- Backfill des lignes existantes : faute d'avoir toujours su via quel
-- salon précis un compte/une carte a été créé(e), on rattache au
-- salon le plus ancien de l'enseigne concernée - approximation
-- raisonnable, la quasi-totalité des données existantes provient d'un
-- seul salon actif par enseigne à ce jour.

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND column_name = 'salon_id');
SET @sql := IF(@c = 0, "ALTER TABLE loyalty_accounts ADD COLUMN salon_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE loyalty_accounts la
SET la.salon_id = (SELECT s.id FROM salons s WHERE s.owner_id = la.owner_id ORDER BY s.created_at ASC LIMIT 1)
WHERE la.salon_id IS NULL;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND index_name = 'uniq_owner_client');
-- L'index à supprimer sert aussi de support à la contrainte de clé
-- étrangère sur owner_id (colonne conservée pour l'historique, mais
-- plus utilisée) - MySQL refuse de le supprimer sans index de
-- remplacement sur owner_id seul, donc on le crée juste avant.
SET @idxfk := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND index_name = 'idx_loyalty_owner_id');
SET @sql := IF(@idx > 0 AND @idxfk = 0, 'CREATE INDEX idx_loyalty_owner_id ON loyalty_accounts(owner_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@idx > 0, 'ALTER TABLE loyalty_accounts DROP INDEX uniq_owner_client', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx2 := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND index_name = 'uniq_salon_client');
SET @sql := IF(@idx2 = 0, 'ALTER TABLE loyalty_accounts ADD UNIQUE KEY uniq_salon_client (salon_id, client_key)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'clients' AND column_name = 'salon_id');
SET @sql := IF(@c = 0, "ALTER TABLE clients ADD COLUMN salon_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE clients c
SET c.salon_id = (SELECT s.id FROM salons s WHERE s.owner_id = c.owner_id ORDER BY s.created_at ASC LIMIT 1)
WHERE c.salon_id IS NULL;

SET @idx3 := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'clients' AND index_name = 'uniq_owner_client_email');
SET @idxfk2 := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'clients' AND index_name = 'idx_clients_owner_id');
SET @sql := IF(@idx3 > 0 AND @idxfk2 = 0, 'CREATE INDEX idx_clients_owner_id ON clients(owner_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@idx3 > 0, 'ALTER TABLE clients DROP INDEX uniq_owner_client_email', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx4 := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'clients' AND index_name = 'uniq_salon_client_email');
SET @sql := IF(@idx4 = 0, 'ALTER TABLE clients ADD UNIQUE KEY uniq_salon_client_email (salon_id, email)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Couleur personnalisable de chaque coiffeur (agenda RDV) - si NULL,
-- une couleur stable est dérivée de son id côté client (jamais de sa
-- position dans une liste triée, qui décalerait les couleurs de tous
-- les autres coiffeurs à chaque ajout/suppression).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barbers' AND column_name = 'color');
SET @sql := IF(@c = 0, "ALTER TABLE barbers ADD COLUMN color VARCHAR(9) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Horaires généraux du salon (Réglages > Calendrier) - un modèle par
-- défaut global, indépendant des horaires propres à chaque coiffeur.
CREATE TABLE IF NOT EXISTS salon_schedules (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  weekday TINYINT NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  UNIQUE KEY uniq_salon_day (salon_id, weekday),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Fermetures exceptionnelles du salon entier (férié, fermeture
-- urgente...) - distinct des congés individuels de chaque coiffeur.
CREATE TABLE IF NOT EXISTS salon_closures (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  reason VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Crédits du chatbot IA (Réglages > toujours 100 gratuits, remis à
-- zéro chaque mois - period_month au format 'YYYY-MM'. Le reset est
-- fait "à la volée" au moment de la première question du mois, pas
-- par une tâche planifiée séparée - plus simple et robuste.
CREATE TABLE IF NOT EXISTS ai_chat_credits (
  salon_id CHAR(36) PRIMARY KEY,
  credits_remaining INT NOT NULL DEFAULT 10,
  period_month CHAR(7) NOT NULL,
  ai_enabled TINYINT(1) NOT NULL DEFAULT 1,
  monthly_credit_limit INT NOT NULL DEFAULT 10,
  unlimited TINYINT(1) NOT NULL DEFAULT 0,
  questions_used_this_month INT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Colonnes ajoutées après coup (activation/désactivation par salon +
-- limite de crédits personnalisable, gérées par le super admin) - le
-- CREATE TABLE ci-dessus suffit pour une base neuve, ce bloc rattrape
-- les bases existantes qui avaient déjà la table sans ces 2 colonnes.
SET @c1 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'ai_chat_credits' AND column_name = 'ai_enabled');
SET @sql := IF(@c1 = 0, 'ALTER TABLE ai_chat_credits ADD COLUMN ai_enabled TINYINT(1) NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c2 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'ai_chat_credits' AND column_name = 'monthly_credit_limit');
SET @sql := IF(@c2 = 0, 'ALTER TABLE ai_chat_credits ADD COLUMN monthly_credit_limit INT NOT NULL DEFAULT 10', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Gratuit/illimité par salon (ignore la limite de crédits) + compteur
-- d'usage réel qui continue d'avancer même en illimité (pour les
-- statistiques du super admin, indépendant du système de blocage).
SET @c3 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'ai_chat_credits' AND column_name = 'unlimited');
SET @sql := IF(@c3 = 0, 'ALTER TABLE ai_chat_credits ADD COLUMN unlimited TINYINT(1) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c4 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'ai_chat_credits' AND column_name = 'questions_used_this_month');
SET @sql := IF(@c4 = 0, 'ALTER TABLE ai_chat_credits ADD COLUMN questions_used_this_month INT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Clés d'API d'automatisation (n8n, projets futurs...) - jamais la
-- valeur en clair stockée, seulement une empreinte à sens unique
-- (SHA-256) : même en cas de fuite de la base, aucune vraie clé n'en
-- est extractible. La clé en clair n'est montrée qu'une seule fois,
-- au moment de sa génération.
CREATE TABLE IF NOT EXISTS api_keys (
  id CHAR(36) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  key_hash CHAR(64) NOT NULL UNIQUE,
  key_preview VARCHAR(20) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  last_used_at DATETIME NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Migration en douceur de la clé déjà en service (AUTOMATION_API_KEY,
-- utilisée par les workflows n8n existants) - jamais changée, juste
-- enregistrée ici comme "clé historique" pour rentrer dans le
-- nouveau système de gestion sans rien casser.
INSERT INTO api_keys (id, name, key_hash, key_preview, created_at)
SELECT UUID(), 'Clé historique (n8n)', '37fd11ef357895fedc4726d7367cae4ce9a4e285946eaed4d0981ba0d01bc22f', '735d830b...', NOW()
WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE key_hash = '37fd11ef357895fedc4726d7367cae4ce9a4e285946eaed4d0981ba0d01bc22f');

-- Gestion de stock optionnelle par produit - décochée par défaut :
-- le produit reste illimité (comportement d'origine, inchangé) tant
-- que le stock n'est pas explicitement activé.
SET @p1 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'stock_enabled');
SET @sql := IF(@p1 = 0, 'ALTER TABLE products ADD COLUMN stock_enabled TINYINT(1) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Produit proposé (ou non) à la réservation en ligne : 0 = vendu uniquement en caisse.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'online_bookable');
SET @sql := IF(@c = 0, 'ALTER TABLE products ADD COLUMN online_bookable TINYINT(1) NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @p2 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'stock_quantity');
SET @sql := IF(@p2 = 0, 'ALTER TABLE products ADD COLUMN stock_quantity INT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Jetons d'assistance (super admin) - stockés en base plutôt qu'en
-- mémoire du process Node, pour survivre à un redémarrage/redéploiement
-- du serveur pendant les 10 minutes de validité (auparavant en Map en
-- mémoire, silencieusement effacée à chaque redéploiement - source
-- d'un vrai bug : le jeton semblait valide mais avait disparu).
CREATE TABLE IF NOT EXISTS impersonation_tokens (
  token VARCHAR(64) PRIMARY KEY,
  owner_id CHAR(36) NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Numéro séquentiel du ticket Z (Z001, Z002...), exigé par la
-- réglementation française sur les logiciels de caisse (loi anti-fraude
-- TVA) : une clôture doit être identifiable par un numéro continu, sans
-- trou, propre à chaque salon.
SET @z1 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'z_number');
SET @sql := IF(@z1 = 0, 'ALTER TABLE cash_closings ADD COLUMN z_number INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Numérote rétroactivement les clôtures déjà existantes (par ordre
-- chronologique, par salon), pour que la colonne soit remplie même sur
-- une base déjà en service.
UPDATE cash_closings c
JOIN (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY salon_id ORDER BY period_end ASC) AS rn
  FROM cash_closings
) t ON t.id = c.id
SET c.z_number = t.rn
WHERE c.z_number IS NULL;

-- Coiffeur "vendeur" d'un produit précis (Barbe, Cire, Parfum...),
-- distinct du coiffeur de toute la vente (sales.barber_id) - permet
-- qu'un autre coiffeur que celui qui a fait la prestation soit crédité
-- pour un produit qu'il a lui-même vendu au client. NULL = pas de
-- vendeur spécifique (retombe sur sales.barber_id dans les stats).
-- Uniquement pertinent pour item_type = 'product' - les prestations et
-- suppléments restent attribués à la vente entière.
SET @si1 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND column_name = 'barber_id');
SET @sql := IF(@si1 = 0, 'ALTER TABLE sale_items ADD COLUMN barber_id CHAR(36) NULL, ADD CONSTRAINT fk_sale_items_barber FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE SET NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Numéro de ticket séquentiel par salon (bien plus lisible sur un ticket
-- imprimé que l'identifiant technique de la vente) - même principe que
-- z_number pour les clôtures de caisse.
SET @st1 := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'ticket_number');
SET @sql := IF(@st1 = 0, 'ALTER TABLE sales ADD COLUMN ticket_number INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Numérote rétroactivement les ventes déjà existantes (par ordre
-- chronologique, par salon), pour que la colonne soit remplie même sur
-- une base déjà en service.
UPDATE sales s
JOIN (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY salon_id ORDER BY created_at ASC) AS rn
  FROM sales
) t ON t.id = s.id
SET s.ticket_number = t.rn
WHERE s.ticket_number IS NULL;

-- Ticket en cours de construction en Caisse (avant paiement), sauvegardé
-- côté serveur par coiffeur - même principe que les coupes en attente
-- d'encaissement (queue.status='done' + barber_id) : peu importe le
-- rechargement de page ou l'appareil, le coiffeur retrouve exactement
-- son ticket en cliquant sur sa bulle. Une seule ligne par coiffeur
-- (barber_id en clé primaire) puisqu'il ne peut avoir qu'un seul ticket
-- en cours à la fois.
CREATE TABLE IF NOT EXISTS ticket_drafts (
  barber_id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  ticket_json LONGTEXT NULL,
  ticket_queue_id CHAR(36) NULL,
  loyalty_discount_json TEXT NULL,
  loyalty_rewards_available INT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (barber_id) REFERENCES barbers(id) ON DELETE CASCADE,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Un cadeau reserve en ligne pour un rendez-vous ne doit plus pouvoir
-- servir a en prendre un autre tant que celui-ci n'est ni honore ni
-- annule - sans ca, le meme code non encore "vraiment" consomme (used_at
-- reste NULL jusqu'a l'encaissement en salon) permettait de reserver un
-- nombre illimite de rendez-vous. NULL = libre, sinon reference le RDV
-- qui bloque actuellement ce cadeau.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'gift_cards' AND column_name = 'pending_appointment_id');
SET @sql := IF(@c = 0, "ALTER TABLE gift_cards ADD COLUMN pending_appointment_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Cote RDV : quel cadeau (s'il y en a un) a servi a le prendre - permet
-- de retrouver et liberer ce cadeau (nouveau code envoye, ancien
-- invalide) si ce rendez-vous precis est annule.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'gift_card_id');
SET @sql := IF(@c = 0, "ALTER TABLE appointments ADD COLUMN gift_card_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Journal d'activite : trace des actions sensibles (catalogue, coiffeurs,
-- salons, compte, clients, cloture de caisse...) pour audit - affiche
-- dans Parametres > Journal d'activite cote dashboard. Ecriture "best
-- effort" (src/lib/activityLog.js) : une erreur d'ecriture ne bloque
-- jamais l'action metier elle-meme.
CREATE TABLE IF NOT EXISTS activity_log (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  actor VARCHAR(120) NOT NULL DEFAULT 'Admin',
  action VARCHAR(60) NOT NULL,
  description VARCHAR(500) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  INDEX idx_activity_log_salon_created (salon_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Telephone du gerant, saisi a la creation du salon (avec indicatif
-- pays, format international) - utile pour une future integration SMS.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'phone');
SET @sql := IF(@c = 0, "ALTER TABLE owners ADD COLUMN phone VARCHAR(30) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Desactivation d'un bon cadeau (menu Marketing) : le rend inutilisable
-- sans le supprimer, distinct de used_at (qui veut dire "deja remis au
-- client"). Un bon desactive doit etre traite partout comme non
-- utilisable, au meme titre qu'un bon deja utilise.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'gift_cards' AND column_name = 'voided_at');
SET @sql := IF(@c = 0, "ALTER TABLE gift_cards ADD COLUMN voided_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- platform_settings.value etait en TEXT (65 Ko max) - trop petit pour
-- l'image de connexion generique (base64), qui a besoin de la meme
-- capacite que settings.value (deja en LONGTEXT).
SET @c := (SELECT COLUMN_TYPE FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'platform_settings' AND column_name = 'value');
SET @sql := IF(@c <> 'longtext', 'ALTER TABLE platform_settings MODIFY COLUMN value LONGTEXT', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Certains coiffeurs (ex. loueurs de fauteuil independants) ne veulent
-- pas suivre le systeme de chrono/file d'attente en temps reel :
-- timer_enabled=0 masque l'onglet Timer pour eux dans Caisse/Poste ET
-- fait retomber la prise de RDV en ligne sur un calcul classique
-- (horaires + duree des prestations), sans tenir compte d'un eventuel
-- retard reel (getBarberBusyMinutesToday n'est alors plus consulte).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barbers' AND column_name = 'timer_enabled');
SET @sql := IF(@c = 0, "ALTER TABLE barbers ADD COLUMN timer_enabled TINYINT(1) NOT NULL DEFAULT 1", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Lien EXPLICITE vers un cadeau que le client a lui-meme indique vouloir
-- utiliser des la reservation (code cadeau saisi) - deja porte par
-- appointments.gift_card_id, mais perdu lors de la promotion vers la
-- file (queue) faute de colonne equivalente ici. Sans cette colonne,
-- impossible de distinguer "ce client vient PRECISEMENT pour ce cadeau"
-- d'un simple rapprochement automatique par identite (client qui a
-- juste un AUTRE cadeau non reclame qui traine, sans rapport avec sa
-- venue du jour) - les deux cas etaient traites pareil a tort.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'gift_card_id');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN gift_card_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Fond de caisse (argent liquide de depart dans le tiroir, sert a
-- rendre la monnaie) declare a chaque cloture - ne fait PAS partie du
-- chiffre d'affaires et reste physiquement dans le tiroir apres la
-- cloture (seules les ventes du jour sont retirees/comptees a part).
-- Un seul fond de caisse pour tout le salon (pas par coiffeur).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'starting_cash_cents');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN starting_cash_cents INT NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Detail supplementaire du ticket Z : chiffre d'affaires par coiffeur
-- et par prestation/produit vendu (demande explicitement, sur le
-- modele d'un ticket Z d'un vrai logiciel de caisse professionnel) -
-- fige au moment de la cloture, comme le reste du ticket.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'by_barber_json');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN by_barber_json TEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'by_item_json');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN by_item_json TEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Recomptage du fond de caisse le lendemain matin, par le premier
-- coiffeur qui se connecte (n'importe lequel) - confirme que l'argent
-- reellement dans le tiroir correspond au fond de caisse declare a la
-- cloture precedente, avant que la journee ne commence (sinon un
-- manque se mélangerait avec les ventes du jour, impossible a repérer
-- ensuite). Ne s'affiche qu'une seule fois par cloture (des que
-- confirme par quelqu'un, plus personne ne revoit le popup).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'recount_confirmed_at');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN recount_confirmed_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'recount_actual_cents');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN recount_actual_cents INT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'recount_confirmed_by');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN recount_confirmed_by VARCHAR(120) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Empeche deux clotures simultanees (course tres improbable mais
-- possible - deux coiffeurs qui cliquent Cloturer en meme temps)
-- d'obtenir le meme numero Z, ce qui serait un probleme de conformite
-- (numerotation sequentielle exigee par la reglementation francaise
-- sur les logiciels de caisse). Trouve lors d'un audit de securite.
SET @c := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND index_name = 'uniq_salon_z');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD UNIQUE KEY uniq_salon_z (salon_id, z_number)", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- File d'attente d'impression pour le pont local (tools/tpe-bridge) :
-- la caisse (navigateur) dépose ici les tickets à imprimer, et le pont
-- installé dans le salon les récupère en interrogeant le serveur
-- (HTTPS -> HTTPS, aucun appel navigateur vers le réseau local, ce que
-- Chrome interdit). Une ligne = un ticket ; pending -> done/failed
-- selon le résultat rapporté par le pont.
CREATE TABLE IF NOT EXISTS print_jobs (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  text LONGTEXT NOT NULL,
  mode VARCHAR(10) NOT NULL DEFAULT 'escpos',
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  printed_at DATETIME NULL,
  INDEX idx_print_jobs_salon (salon_id, status),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Clé du pont d'impression par salon (hashée, même modèle que api_keys) :
-- permet au pont installé dans le salon de récupérer UNIQUEMENT les
-- tickets de son salon, sans jamais transmettre la clé en clair en base.
CREATE TABLE IF NOT EXISTS bridge_keys (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  key_hash CHAR(64) NOT NULL,
  key_preview VARCHAR(16) NOT NULL,
  last_seen_at DATETIME NULL,
  last_charge_poll_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_salon_bridge (salon_id),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Demandes de paiement CB déléguées au pont local : la caisse (HTTPS)
-- dépose la demande ici, le pont du salon la récupère par polling,
-- parle au TPE en TCP local (Concert v3) et rapporte le résultat.
-- pending -> done/failed ; les demandes jamais réclamées expirent
-- (purge au-delà de 10 min, la caisse a déjà timeouté de son côté).
CREATE TABLE IF NOT EXISTS tpe_charge_jobs (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  amount_cents INT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  result_json TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL,
  INDEX idx_tpe_charge_salon (salon_id, status),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Lien entre une vente et la fiche de visite (queue) dont elle vient,
-- pour pouvoir annuler la vente si la fiche est supprimee (sinon le
-- Dashboard - qui calcule son CA depuis queue - et la Caisse/les
-- tickets Z - qui le calculent depuis sales - divergent silencieusement
-- des qu'une fiche deja payee est supprimee). NULL pour une vente
-- directe sans fiche de visite (produit vendu seul, etc.).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'queue_id');
SET @sql := IF(@c = 0, "ALTER TABLE sales ADD COLUMN queue_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Ventilation TVA par taux (CA TTC/HT/TVA pour chaque taux applique),
-- demandee suite a un test de cloture ou l'utilisateur a remarque son
-- absence par rapport a un vrai ticket Z de logiciel de caisse.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'vat_json');
SET @sql := IF(@c = 0, "ALTER TABLE cash_closings ADD COLUMN vat_json TEXT NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- Fiabilisation de l'encaissement (audit de la caisse)
-- ============================================================

-- Identifiant de tentative d'encaissement fourni par la caisse : rejouer la
-- meme demande (reseau coupe, double envoi, nouvel essai apres une carte
-- debitee) renvoie la vente deja creee au lieu d'en creer une seconde.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'client_request_id');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD COLUMN client_request_id VARCHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'sales' AND index_name = 'uniq_salon_request');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD UNIQUE KEY uniq_salon_request (salon_id, client_request_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Numero de ticket unique par salon (numerotation sequentielle exigee).
-- Filet de securite en plus du verrou applicatif (lib/cashLock.js). Ajoute
-- seulement s'il n'existe AUCUN doublon aujourd'hui - sinon la commande
-- echouerait ; dans ce cas la requete ci-dessous liste les doublons a
-- corriger a la main avant de relancer cette migration :
--   SELECT salon_id, ticket_number, COUNT(*) FROM sales
--   WHERE ticket_number IS NOT NULL GROUP BY salon_id, ticket_number HAVING COUNT(*) > 1;
SET @dups := (SELECT COUNT(*) FROM (SELECT 1 FROM sales WHERE ticket_number IS NOT NULL GROUP BY salon_id, ticket_number HAVING COUNT(*) > 1) d);
SET @c := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'sales' AND index_name = 'uniq_salon_ticket');
SET @sql := IF(@c = 0 AND @dups = 0, 'ALTER TABLE sales ADD UNIQUE KEY uniq_salon_ticket (salon_id, ticket_number)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- Code-barres sur les produits (scanner USB a la caisse)
-- ============================================================

-- NULL autorise (un produit peut ne pas avoir de code) ; la contrainte
-- d'unicite ci-dessous n'empeche pas plusieurs produits d'avoir NULL
-- (MySQL n'applique l'unicite qu'entre valeurs non-NULL).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'barcode');
SET @sql := IF(@c = 0, 'ALTER TABLE products ADD COLUMN barcode VARCHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'products' AND index_name = 'uniq_salon_barcode');
SET @sql := IF(@c = 0, 'ALTER TABLE products ADD UNIQUE KEY uniq_salon_barcode (salon_id, barcode)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- Produits choisis d'avance par le client au moment de la reservation
-- (ex: une boisson, en plus de sa coupe) - jamais de duree associee
-- (contrairement aux supplements) : acheter un produit n'allonge pas la
-- prestation. Meme principe que appointment_extras/queue_extras, avec
-- une quantite en plus (on peut vouloir 2 boissons).
-- ============================================================
CREATE TABLE IF NOT EXISTS appointment_products (
  appointment_id CHAR(36) NOT NULL,
  product_id CHAR(36) NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  PRIMARY KEY (appointment_id, product_id),
  FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS queue_products (
  queue_id CHAR(36) NOT NULL,
  product_id CHAR(36) NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  PRIMARY KEY (queue_id, product_id),
  FOREIGN KEY (queue_id) REFERENCES queue(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================
-- Suppression d'un article du catalogue (prestation / supplement / produit)
-- ============================================================
-- deleted_at : l'article a ete SUPPRIME depuis l'administration. S'il n'a jamais
-- servi, il est efface pour de bon (cette colonne ne sert alors a rien). S'il
-- figure dans l'historique (passages, rendez-vous), il est GARDE ici, invisible
-- partout (admin, caisse, borne, reservation) : l'historique, lui, y fait
-- reference (queue.service_id n'a aucune cle etrangere, et appointments.service_id
-- est en ON DELETE CASCADE - un effacement physique ferait disparaitre ces
-- passages ou ces rendez-vous). Distinct de active=0 ("archive"), qui reste
-- visible dans l'admin avec le bouton Reactiver.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'services' AND column_name = 'deleted_at');
SET @sql := IF(@c = 0, 'ALTER TABLE services ADD COLUMN deleted_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'extras' AND column_name = 'deleted_at');
SET @sql := IF(@c = 0, 'ALTER TABLE extras ADD COLUMN deleted_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'deleted_at');
SET @sql := IF(@c = 0, 'ALTER TABLE products ADD COLUMN deleted_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- Anciens identifiants (slugs) de salons
-- ============================================================
-- Quand l'identifiant d'un salon change (super-admin), l'ancien reste valable pour TOUJOURS et mene au meme salon :
-- le lien deja donne aux clients (?salon=ancien), les liens d'annulation et de confirmation deja envoyes par e-mail,
-- les favoris de l'equipe, les QR codes... continuent de fonctionner. Un ancien identifiant reste aussi RESERVE : aucun
-- autre salon ne peut le reprendre (sinon il detournerait ces liens).
CREATE TABLE IF NOT EXISTS salon_slug_aliases (
  slug VARCHAR(80) NOT NULL PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Paiement PARTAGE (une partie en especes, le reste par carte) : une seule vente,
-- payment_method = 'partage', et cash_cents = la part payee en especes (NULL sinon).
-- La part carte = total_price_cents - cash_cents.
-- Paiement CB validé À LA MAIN (« Le client a payé sur le terminal ») : la caisse n'a pas reçu la réponse du
-- terminal, le coiffeur a vérifié sur le TPE que le paiement était accepté. Nom de la personne qui a validé.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'card_manual_by');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD COLUMN card_manual_by VARCHAR(100) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'cash_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD COLUMN cash_cents INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- SMS (rappel 24h avant le RDV) - envoi par n8n via Brevo.
-- sms_credits : solde PREPAYE par salon, gere par le super admin
-- (credits_granted = total accorde, credits_used = deja consomme,
-- 1 SMS = 1 segment Brevo, un message long coute plusieurs segments).
-- sms_log : un seul enregistrement par RDV (anti-doublon). Statuts :
-- pending (remis a n8n), sent, failed (erreur Brevo), no_credit
-- (non envoye : plus de credits - re-essaye tant que le RDV est a venir).
-- ============================================================
CREATE TABLE IF NOT EXISTS sms_credits (
  salon_id CHAR(36) PRIMARY KEY,
  sms_enabled TINYINT(1) NOT NULL DEFAULT 1,
  credits_granted INT NOT NULL DEFAULT 2000,
  credits_used INT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sms_log (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  appointment_id CHAR(36) NOT NULL,
  kind VARCHAR(20) NOT NULL DEFAULT 'reminder',
  client_name VARCHAR(255) NULL,
  phone VARCHAR(30) NULL,
  sender VARCHAR(20) NULL,
  message TEXT NULL,
  segments INT NOT NULL DEFAULT 1,
  attempts INT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  provider_message_id VARCHAR(100) NULL,
  error VARCHAR(500) NULL,
  scheduled_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sent_at DATETIME NULL,
  UNIQUE KEY uq_sms_log_appt_kind (appointment_id, kind),
  INDEX idx_sms_log_salon_created (salon_id, created_at),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE,
  FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Credits SMS mensuels : dotation remise a zero le 1er du mois (credits_used et bonus), bonus ponctuel du mois.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sms_credits' AND column_name = 'credits_bonus');
SET @sql := IF(@c = 0, "ALTER TABLE sms_credits ADD COLUMN credits_bonus INT NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sms_credits' AND column_name = 'period_month');
SET @sql := IF(@c = 0, "ALTER TABLE sms_credits ADD COLUMN period_month CHAR(7) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
UPDATE sms_credits SET period_month = DATE_FORMAT(CONVERT_TZ(NOW(), '+00:00', '+02:00'), '%Y-%m') WHERE period_month IS NULL;
-- SMS de test : pas de RDV associe (kind = 'test'), mais ils comptent dans les credits.
ALTER TABLE sms_log MODIFY appointment_id CHAR(36) NULL;
-- Les anciens messages par defaut enregistres tels quels suivent a nouveau le message par defaut actuel.
DELETE FROM settings WHERE `key` = 'sms_reminder_template' AND value IN (
  'Bonjour {prenom}, rappel de votre RDV {date} a {heure} chez {salon}. A demain !',
  'Bonjour {prenom}, rappel de votre RDV {date} a {heure} avec {coiffeur} chez {salon}. Annuler : {lien}',
  'Bonjour {prenom}, rappel de votre RDV {date} a {heure} avec {coiffeur} chez {salon}. Pour annuler, utilisez le lien recu par email ou dans votre compte client.'
);


-- TVA nommées : l'admin définit ses propres taux (nom + pourcentage) et
-- choisit le taux de chaque article. vat_rate_id NULL = taux par défaut
-- (le premier de la liste).
CREATE TABLE IF NOT EXISTS vat_rates (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  name VARCHAR(100) NOT NULL,
  rate DECIMAL(5,2) NOT NULL DEFAULT 20,
  sort_order INT NOT NULL DEFAULT 0,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'services' AND column_name = 'vat_rate_id');
SET @sql := IF(@c = 0, "ALTER TABLE services ADD COLUMN vat_rate_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'extras' AND column_name = 'vat_rate_id');
SET @sql := IF(@c = 0, "ALTER TABLE extras ADD COLUMN vat_rate_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'vat_rate_id');
SET @sql := IF(@c = 0, "ALTER TABLE products ADD COLUMN vat_rate_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND column_name = 'vat_rate');
SET @sql := IF(@c = 0, "ALTER TABLE sale_items ADD COLUMN vat_rate DECIMAL(5,2) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;


-- Catégories du catalogue (familles d'articles) : une liste par type
-- (services, extras, products), gérée par l'admin. Un article pointe vers
-- sa catégorie (category_id), NULL = sans catégorie.
CREATE TABLE IF NOT EXISTS catalog_categories (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  name VARCHAR(100) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'services' AND column_name = 'category_id');
SET @sql := IF(@c = 0, "ALTER TABLE services ADD COLUMN category_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'extras' AND column_name = 'category_id');
SET @sql := IF(@c = 0, "ALTER TABLE extras ADD COLUMN category_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'products' AND column_name = 'category_id');
SET @sql := IF(@c = 0, "ALTER TABLE products ADD COLUMN category_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Reprise de l'ancien texte libre products.category : une catégorie par
-- valeur distincte (rejouable : rien n'est recréé si elle existe déjà).
INSERT INTO catalog_categories (id, salon_id, kind, name, sort_order)
SELECT UUID(), t.salon_id, 'products', t.cat, 0
FROM (SELECT DISTINCT salon_id, TRIM(category) AS cat FROM products WHERE category IS NOT NULL AND TRIM(category) <> '') t
WHERE NOT EXISTS (SELECT 1 FROM catalog_categories c WHERE c.salon_id = t.salon_id AND c.kind = 'products' AND c.name = t.cat);
UPDATE products p JOIN catalog_categories c ON c.salon_id = p.salon_id AND c.kind = 'products' AND c.name = TRIM(p.category)
SET p.category_id = c.id
WHERE p.category_id IS NULL AND p.category IS NOT NULL AND TRIM(p.category) <> '';

-- ============================================================
-- Reservation a plusieurs (un parent + ses enfants, des amis...)
-- ============================================================
-- group_id : les rendez-vous pris ensemble partagent le meme group_id (annulation de
-- tout le groupe d'un coup, mail de confirmation unique). NULL = rendez-vous simple.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'group_id');
SET @sql := IF(@c = 0, "ALTER TABLE appointments ADD COLUMN group_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_group');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_appointments_group ON appointments(group_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- « Mes proches » : les personnes qu'un client reserve regulierement avec lui (ses enfants...).
-- Rattaches au COMPTE client (donc valables dans tous les salons de l'enseigne). Seul le prenom
-- est memorise : le rendez-vous reste au nom/email/telephone du parent.
CREATE TABLE IF NOT EXISTS client_relatives (
  id CHAR(36) PRIMARY KEY,
  client_id CHAR(36) NOT NULL,
  name VARCHAR(100) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'client_relatives' AND index_name = 'idx_client_relatives_client');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_client_relatives_client ON client_relatives(client_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Encaissement A L'AVANCE : un client de la file (en attente ou en cours) peut regler avant sa coupe.
-- prepaid_at = moment de ce reglement anticipe (paid_at est pose en meme temps, donc il n'apparait
-- plus dans "En attente d'encaissement"). Si un supplement est ajoute ensuite, le RESTE A PAYER
-- reapparait a la fin de la coupe ; balance_paid_at = moment ou ce reste a ete regle (ou constate nul).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'prepaid_at');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN prepaid_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'balance_paid_at');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN balance_paid_at DATETIME NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- RDV jamais demarre (ni « Commencer » ni « Absent ») : a la fin de son creneau prevu, il passe tout seul
-- « termine » et part dans « A encaisser » avec auto_unstarted = 1 (« Non demarre — a verifier »).
-- Il ne compte dans les statistiques qu'une fois encaisse ; « Absent » en caisse le retire.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'auto_unstarted');
SET @sql := IF(@c = 0, "ALTER TABLE queue ADD COLUMN auto_unstarted TINYINT(1) NOT NULL DEFAULT 0", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Changement d'email client : l'ancienne adresse reste active jusqu'à validation.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'clients' AND column_name = 'pending_email');
SET @sql := IF(@c = 0, 'ALTER TABLE clients ADD COLUMN pending_email VARCHAR(255) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Vérification différée du changement d'email administrateur.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'pending_email');
SET @sql := IF(@c = 0, 'ALTER TABLE owners ADD COLUMN pending_email VARCHAR(255) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'email_change_token');
SET @sql := IF(@c = 0, 'ALTER TABLE owners ADD COLUMN email_change_token VARCHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'owners' AND column_name = 'email_change_expires');
SET @sql := IF(@c = 0, 'ALTER TABLE owners ADD COLUMN email_change_expires DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Compteurs de tentatives persistants et partagés entre instances.
CREATE TABLE IF NOT EXISTS security_attempts (
  attempt_key VARCHAR(191) PRIMARY KEY,
  failure_count INT NOT NULL DEFAULT 0,
  first_at DATETIME(3) NOT NULL,
  blocked_until DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Plus de coiffeurs « Sans RDV uniquement » : tous prennent des RDV, et leurs jours sans RDV se cochent dans leur
-- calendrier (onglet Congés, table barber_walkin_days). Les coiffeurs « Masqué partout » ne bougent pas.
UPDATE barbers SET accepts_appointments = 1, kiosk_hidden = 1 WHERE accepts_appointments = 0 AND kiosk_hidden = 0;

-- Coiffeur supprime (bouton « Supprimer ») : la ligne reste pour l'historique (ventes, stats, tickets), mais il
-- disparait de toutes les listes. Son nom prend la mention « (supprimé) ».
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barbers' AND column_name = 'deleted_at');
SET @sql := IF(@c = 0, 'ALTER TABLE barbers ADD COLUMN deleted_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Codes PIN qui ont deja servi (coiffeur supprime, ou code remplace) : jamais redonnes a un autre coiffeur.
CREATE TABLE IF NOT EXISTS barber_retired_pins (
  salon_id CHAR(36) NOT NULL,
  pin_code VARCHAR(10) NOT NULL,
  retired_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (salon_id, pin_code),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Journal des erreurs serveur (« Erreur interne du serveur ») : lisible par le super admin, sans acces au serveur.
-- Jamais le contenu de la requete (donnees clients) : seulement la page appelee et l'erreur. Les 500 dernieres.
CREATE TABLE IF NOT EXISTS server_errors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  salon_id CHAR(36) NULL,
  method VARCHAR(10) NOT NULL DEFAULT '',
  path VARCHAR(300) NOT NULL DEFAULT '',
  message VARCHAR(1000) NOT NULL DEFAULT '',
  detail TEXT NULL,
  INDEX idx_server_errors_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- « Supplément seul » : prestation cachee (0 min, 0 EUR) utilisee quand un client ne reserve que des supplements.
-- system_kind = 'extras_only' ; jamais affichee dans les listes du catalogue (voir src/lib/extrasOnly.js).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'services' AND column_name = 'system_kind');
SET @sql := IF(@c = 0, 'ALTER TABLE services ADD COLUMN system_kind VARCHAR(20) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Identifiants du catalogue (prestations, supplements) : jusqu'a 60 caracteres (services.id / extras.id VARCHAR(60),
-- fabriques a partir du nom). Ces colonnes n'en acceptaient que 36 : une prestation au nom long, ou la prestation
-- cachee « Supplement seul », faisait echouer le RDV (« Data too long for column 'service_id' »).
-- MariaDB refuse de modifier une colonne liee (cle etrangere) : on retire le lien, on elargit, on remet le lien.
-- Rejouable sans risque : chaque etape verifie l'etat reel (le lien est remis meme apres un arret en cours de route).
SET FOREIGN_KEY_CHECKS = 0;
SET @c := (SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'service_id');
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointments' AND COLUMN_NAME = 'service_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@c < 60 AND @fk IS NOT NULL, CONCAT('ALTER TABLE appointments DROP FOREIGN KEY ', @fk), 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@c < 60, 'ALTER TABLE appointments MODIFY service_id VARCHAR(60) NOT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointments' AND COLUMN_NAME = 'service_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@fk IS NULL, 'ALTER TABLE appointments ADD FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointment_extras' AND column_name = 'extra_id');
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointment_extras' AND COLUMN_NAME = 'extra_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@c < 60 AND @fk IS NOT NULL, CONCAT('ALTER TABLE appointment_extras DROP FOREIGN KEY ', @fk), 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@c < 60, 'ALTER TABLE appointment_extras MODIFY extra_id VARCHAR(60) NOT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointment_extras' AND COLUMN_NAME = 'extra_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@fk IS NULL, 'ALTER TABLE appointment_extras ADD FOREIGN KEY (extra_id) REFERENCES extras(id) ON DELETE CASCADE', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_service_prices' AND column_name = 'service_id');
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'barber_service_prices' AND COLUMN_NAME = 'service_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@c < 60 AND @fk IS NOT NULL, CONCAT('ALTER TABLE barber_service_prices DROP FOREIGN KEY ', @fk), 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@c < 60, 'ALTER TABLE barber_service_prices MODIFY service_id VARCHAR(60) NOT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'barber_service_prices' AND COLUMN_NAME = 'service_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@fk IS NULL, 'ALTER TABLE barber_service_prices ADD FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_extra_prices' AND column_name = 'extra_id');
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'barber_extra_prices' AND COLUMN_NAME = 'extra_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@c < 60 AND @fk IS NOT NULL, CONCAT('ALTER TABLE barber_extra_prices DROP FOREIGN KEY ', @fk), 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@c < 60, 'ALTER TABLE barber_extra_prices MODIFY extra_id VARCHAR(60) NOT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'barber_extra_prices' AND COLUMN_NAME = 'extra_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@fk IS NULL, 'ALTER TABLE barber_extra_prices ADD FOREIGN KEY (extra_id) REFERENCES extras(id) ON DELETE CASCADE', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND column_name = 'item_id');
SET @fk := (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_items' AND COLUMN_NAME = 'item_id' AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1);
SET @sql := IF(@c < 60 AND @fk IS NOT NULL, CONCAT('ALTER TABLE sale_items DROP FOREIGN KEY ', @fk), 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @sql := IF(@c < 60, 'ALTER TABLE sale_items MODIFY item_id VARCHAR(60) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET FOREIGN_KEY_CHECKS = 1;

-- Encaissement groupe : une vente peut regler plusieurs passages (groupe de RDV, client qui paie pour un autre).
-- sale_items.queue_id = le passage de la personne pour qui est cette ligne (NULL = celui de la vente, sales.queue_id).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND column_name = 'queue_id');
SET @sql := IF(@c = 0, "ALTER TABLE sale_items ADD COLUMN queue_id CHAR(36) NULL", 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND index_name = 'idx_sale_items_queue');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_sale_items_queue ON sale_items(queue_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- RDV en ligne SANS compte : l'email est vérifié par un code à 6 chiffres avant d'enregistrer le RDV.
-- payload = la réservation (coiffeur « premier disponible » déjà choisi) ; holds = créneaux gardés pendant la
-- vérification (JSON [{barber_id, date, start, end}] en minutes), libres dès que expires_at est passé.
-- 3 codes au plus (sends), 3 essais par code (attempts), 60 s par code.
CREATE TABLE IF NOT EXISTS booking_verifications (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  email VARCHAR(255) NOT NULL,
  kind VARCHAR(10) NOT NULL,
  payload MEDIUMTEXT NOT NULL,
  holds TEXT NULL,
  code_hash CHAR(64) NULL,
  expires_at DATETIME NOT NULL,
  sends INT NOT NULL DEFAULT 1,
  attempts INT NOT NULL DEFAULT 0,
  status VARCHAR(12) NOT NULL DEFAULT 'pending',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bv_salon (salon_id, status, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- « Je l'ai pris » : client sans RDV pris par un autre coiffeur que celui choisi au kiosk (qui l'avait, qui l'a pris,
-- qui l'a signale, quand). Sert a prevenir l'autre coiffeur et au journal.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'queue' AND column_name = 'taken_from_barber_id');
SET @sql := IF(@c = 0, 'ALTER TABLE queue ADD COLUMN taken_from_barber_id CHAR(36) NULL, ADD COLUMN taken_by_barber_id CHAR(36) NULL, ADD COLUMN taken_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Décaler un RDV de 5 min depuis l'agenda du poste (client non prévenu) : heure réservée par le client, gardée
-- tant que le RDV est décalé (NULL = pas décalé). Les rappels et le compte client montrent cette heure-là.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'client_time');
SET @sql := IF(@c = 0, 'ALTER TABLE appointments ADD COLUMN client_time DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- RDV « forcé » par l'équipe dans un créneau trop court (chevauche le RDV suivant) : qui l'a forcé et quand.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'forced_by');
SET @sql := IF(@c = 0, 'ALTER TABLE appointments ADD COLUMN forced_by VARCHAR(120) NULL, ADD COLUMN forced_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Création de compte client : acceptation des CGU et de la politique de confidentialité (date + version des textes).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'clients' AND column_name = 'terms_accepted_at');
SET @sql := IF(@c = 0, 'ALTER TABLE clients ADD COLUMN terms_accepted_at DATETIME NULL, ADD COLUMN terms_version VARCHAR(20) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Fidélité : PLUSIEURS cartes par enseigne, créées et publiées par l'admin (Marketing). Chaque carte a ses paliers
-- (points -> remise % prestation, remise % produit ou article offert) et ses articles qui rapportent des points
-- (tous, ou seulement ceux cochés). Un client peut avoir plusieurs cartes activées, chacune avec ses points.
-- La carte qui existait avant devient la première carte (créée au démarrage par loyaltyCards.ensureDefaultCards).
CREATE TABLE IF NOT EXISTS loyalty_cards (
  id CHAR(36) PRIMARY KEY,
  owner_id CHAR(36) NOT NULL,
  name VARCHAR(120) NOT NULL,
  published TINYINT(1) NOT NULL DEFAULT 1,
  auto_on_signup TINYINT(1) NOT NULL DEFAULT 0,
  scope_all TINYINT(1) NOT NULL DEFAULT 1,
  uses_salon_image TINYINT(1) NOT NULL DEFAULT 0,
  image_url MEDIUMTEXT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_loyalty_cards_owner (owner_id),
  FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS loyalty_card_tiers (
  id CHAR(36) PRIMARY KEY,
  card_id CHAR(36) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  points INT NOT NULL,
  reward VARCHAR(20) NOT NULL,
  pct INT NULL,
  free_item_kind VARCHAR(20) NULL,
  free_item_id VARCHAR(60) NULL,
  INDEX idx_loyalty_tiers_card (card_id),
  FOREIGN KEY (card_id) REFERENCES loyalty_cards(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS loyalty_card_items (
  card_id CHAR(36) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  item_id VARCHAR(60) NOT NULL,
  PRIMARY KEY (card_id, kind, item_id),
  FOREIGN KEY (card_id) REFERENCES loyalty_cards(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND column_name = 'card_id');
SET @sql := IF(@c = 0, 'ALTER TABLE loyalty_accounts ADD COLUMN card_id CHAR(36) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Une carte de chaque type par client et par salon : l'index unique passe de (salon, client) à (salon, client, carte).
SET @n := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND index_name = 'uniq_salon_client');
SET @sql := IF(@n = 2, 'ALTER TABLE loyalty_accounts DROP INDEX uniq_salon_client, ADD UNIQUE KEY uniq_salon_client (salon_id, client_key, card_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Qui a désactivé une carte : 'admin' (le client ne peut pas la réactiver lui-même) ou 'client' (depuis son compte).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'loyalty_accounts' AND column_name = 'disabled_by');
SET @sql := IF(@c = 0, 'ALTER TABLE loyalty_accounts ADD COLUMN disabled_by VARCHAR(10) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Crédit produits des coiffeurs : le coiffeur recharge son crédit à la caisse (vente normale),
-- puis prend ses produits (boissons, soins...) depuis son poste : le stock baisse et son crédit aussi.
-- Solde = somme des mouvements (+ recharge / ajustement, − produit pris).
CREATE TABLE IF NOT EXISTS barber_credit_moves (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  barber_id CHAR(36) NOT NULL,
  kind VARCHAR(10) NOT NULL,
  amount_cents INT NOT NULL,
  product_id CHAR(36) NULL,
  product_name VARCHAR(255) NULL,
  value_cents INT NULL,
  sale_id CHAR(36) NULL,
  note VARCHAR(255) NULL,
  undone_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_bcm_barber (salon_id, barber_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Prix du produit au moment où il est pris (aussi pour un coiffeur « gratuit », dont le crédit ne bouge pas).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_credit_moves' AND column_name = 'value_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE barber_credit_moves ADD COLUMN value_cents INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Origine d'une annulation de RDV : 'client' (lien de l'email / compte client, ou client qui a prévenu le salon)
-- ou 'salon' (coiffeur / admin). NULL = annulé avant ce suivi (« origine inconnue » dans les statistiques).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'cancelled_by');
SET @sql := IF(@c = 0, 'ALTER TABLE appointments ADD COLUMN cancelled_by VARCHAR(10) NULL, ADD COLUMN cancelled_via VARCHAR(10) NULL, ADD COLUMN cancelled_by_name VARCHAR(120) NULL, ADD COLUMN cancelled_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- Performance (test de charge, déc. 2026) : index combinés « salon + … ». Chaque écran interroge le serveur
-- toutes les 2 à 4 s ; sans eux, la base relisait l'historique entier du salon (des milliers de lignes, de plus
-- en plus avec le temps). Aucun effet sur les résultats, seulement sur la vitesse.
-- ============================================================
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_salon_status');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_salon_status ON queue(salon_id, status, checkin_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_salon_taken');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_salon_taken ON queue(salon_id, taken_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_salon_status_paid');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_salon_status_paid ON queue(salon_id, status, paid_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'queue' AND index_name = 'idx_queue_salon_status_prepaid');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_queue_salon_status_prepaid ON queue(salon_id, status, prepaid_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'sales' AND index_name = 'idx_sales_salon_created');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_sales_salon_created ON sales(salon_id, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_salon_sched');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_appointments_salon_sched ON appointments(salon_id, scheduled_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Remise en caisse : montant total remisé de la vente, libellé (« 10 % » ou « 5,00 € »), motif obligatoire et
-- qui l'a accordée. Chaque ligne garde son prix AVANT remise (original_price_cents) ; unit_price_cents reste le
-- prix réellement encaissé (TVA, chiffre par coiffeur, statistiques et Z restent justes sans autre calcul).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'discount_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD COLUMN discount_cents INT NOT NULL DEFAULT 0, ADD COLUMN discount_label VARCHAR(40) NULL, ADD COLUMN discount_reason VARCHAR(100) NULL, ADD COLUMN discount_by VARCHAR(100) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND column_name = 'original_price_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE sale_items ADD COLUMN original_price_cents INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'discount_json');
SET @sql := IF(@c = 0, 'ALTER TABLE cash_closings ADD COLUMN discount_json TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
-- Tiroirs clients : retrouver vite les ventes remisées d'un salon (lib/saleDiscounts.js).
SET @idx := (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'sales' AND index_name = 'idx_sales_salon_discount');
SET @sql := IF(@idx = 0, 'CREATE INDEX idx_sales_salon_discount ON sales(salon_id, discount_cents)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- RDV « extra » : ajouté par l'équipe en dehors des horaires du coiffeur (avant l'ouverture, pendant la pause, après
-- la fermeture). Jamais proposé en ligne. Par qui et quand (UTC).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'extra_by');
SET @sql := IF(@c = 0, 'ALTER TABLE appointments ADD COLUMN extra_by VARCHAR(120) NULL, ADD COLUMN extra_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- RDV extra réglés par coiffeur et par jour (Coiffeurs > Horaires > « + Extra ») : sa propre plage (extra_from / extra_to)
-- ou « Pas d'extra ce jour-là » (extra_off = 1). Rien de réglé : la plage générale du salon (Réglages > Calendrier).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'barber_schedules' AND column_name = 'extra_off');
SET @sql := IF(@c = 0, 'ALTER TABLE barber_schedules ADD COLUMN extra_from TIME NULL, ADD COLUMN extra_to TIME NULL, ADD COLUMN extra_off TINYINT(1) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Réparation : les ventes coupaient l'identifiant catalogue à 36 caractères. Un supplément / une prestation au nom long
-- (ex. « cire_epilation_oreilles_pommettes_nez ») payé d'avance réapparaissait en « reste à payer ». On remet
-- l'identifiant complet quand le préfixe de 36 caractères désigne un seul article du salon (et aucun article court).
UPDATE sale_items si JOIN sales s ON s.id = si.sale_id
  JOIN (SELECT salon_id, LEFT(id, 36) AS p, MIN(id) AS full_id FROM extras WHERE CHAR_LENGTH(id) > 36 GROUP BY salon_id, LEFT(id, 36) HAVING COUNT(*) = 1) e
    ON e.salon_id = s.salon_id AND e.p = si.item_id
  SET si.item_id = e.full_id
  WHERE si.item_type = 'extra' AND CHAR_LENGTH(si.item_id) = 36 AND NOT EXISTS (SELECT 1 FROM extras x WHERE x.id = si.item_id);
UPDATE sale_items si JOIN sales s ON s.id = si.sale_id
  JOIN (SELECT salon_id, LEFT(id, 36) AS p, MIN(id) AS full_id FROM services WHERE CHAR_LENGTH(id) > 36 GROUP BY salon_id, LEFT(id, 36) HAVING COUNT(*) = 1) e
    ON e.salon_id = s.salon_id AND e.p = si.item_id
  SET si.item_id = e.full_id
  WHERE si.item_type = 'service' AND CHAR_LENGTH(si.item_id) = 36 AND NOT EXISTS (SELECT 1 FROM services x WHERE x.id = si.item_id);
UPDATE sale_items si JOIN sales s ON s.id = si.sale_id
  JOIN (SELECT salon_id, LEFT(id, 36) AS p, MIN(id) AS full_id FROM products WHERE CHAR_LENGTH(id) > 36 GROUP BY salon_id, LEFT(id, 36) HAVING COUNT(*) = 1) e
    ON e.salon_id = s.salon_id AND e.p = si.item_id
  SET si.item_id = e.full_id
  WHERE si.item_type = 'product' AND CHAR_LENGTH(si.item_id) = 36 AND NOT EXISTS (SELECT 1 FROM products x WHERE x.id = si.item_id);

-- Carte de fidélité dans le téléphone (Google Wallet ; Apple Wallet ensuite). Les points restent dans loyalty_accounts :
-- ces tables ne contiennent que le design publié par chaque salon et le suivi des cartes ajoutées (src/lib/wallet.js).
CREATE TABLE IF NOT EXISTS wallet_designs (
  salon_id CHAR(36) PRIMARY KEY,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  title VARCHAR(40) NOT NULL,
  color CHAR(7) NOT NULL,
  band VARCHAR(10) NOT NULL DEFAULT 'plain',
  logo_png MEDIUMTEXT NOT NULL,
  hero_img MEDIUMTEXT NOT NULL,
  base_url VARCHAR(200) NOT NULL,
  version INT NOT NULL DEFAULT 1,
  published_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  google_version INT NOT NULL DEFAULT 0,
  google_error VARCHAR(255) NULL,
  google_attempts INT NOT NULL DEFAULT 0,
  google_next_try DATETIME NULL,
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Une ligne par carte (compte de fidélité) dont le lien a été demandé. Pas de clé étrangère vers loyalty_accounts :
-- si le compte est supprimé, il faut encore pouvoir désactiver la carte dans le téléphone.
CREATE TABLE IF NOT EXISTS wallet_passes (
  account_id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  scan_code CHAR(20) NOT NULL,
  link_token CHAR(32) NOT NULL,
  google_created TINYINT(1) NOT NULL DEFAULT 0,
  synced_points INT NOT NULL DEFAULT 0,
  synced_active TINYINT(1) NOT NULL DEFAULT 1,
  synced_name VARCHAR(255) NOT NULL DEFAULT '',
  force_sync TINYINT(1) NOT NULL DEFAULT 0,
  attempts INT NOT NULL DEFAULT 0,
  next_try DATETIME NULL,
  last_error VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_wallet_scan (scan_code),
  UNIQUE KEY uniq_wallet_link (link_token),
  INDEX idx_wallet_salon (salon_id, google_created),
  FOREIGN KEY (salon_id) REFERENCES salons(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE wallet_passes MODIFY synced_name VARCHAR(255) NOT NULL DEFAULT '';

-- Apple Wallet : images propres à l'iPhone (dessinées à la publication), suivi des cartes et iPhone abonnés aux mises à jour.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'wallet_designs' AND column_name = 'apple_strip');
SET @sql := IF(@c = 0, 'ALTER TABLE wallet_designs ADD COLUMN apple_icon MEDIUMTEXT NULL, ADD COLUMN apple_logo MEDIUMTEXT NULL, ADD COLUMN apple_strip MEDIUMTEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
-- apple_state : contenu de la dernière version annoncée (NULL = jamais téléchargée) ; apple_tag : sa date (ms) ; apple_push = 1 : iPhone à prévenir.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'wallet_passes' AND column_name = 'apple_state');
SET @sql := IF(@c = 0, 'ALTER TABLE wallet_passes ADD COLUMN apple_state VARCHAR(400) NULL, ADD COLUMN apple_tag BIGINT NOT NULL DEFAULT 0, ADD COLUMN apple_push TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN apple_attempts INT NOT NULL DEFAULT 0, ADD COLUMN apple_next_try DATETIME NULL, ADD COLUMN apple_error VARCHAR(255) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS wallet_apple_devices (
  device_id VARCHAR(100) NOT NULL,
  account_id CHAR(36) NOT NULL,
  push_token VARCHAR(200) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (device_id, account_id),
  INDEX idx_wallet_device_account (account_id),
  FOREIGN KEY (account_id) REFERENCES wallet_passes(account_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Espèces : montant donné par le client (NULL = non demandé : anciennes ventes, carte). Rendu = reçu - part en espèces.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'cash_received_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD COLUMN cash_received_cents INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- Carte cadeau en CRÉDIT (déc. 2026) : une carte = un montant qui se dépense en plusieurs fois. Le solde n'est jamais stocké :
-- c'est la somme des mouvements (gift_card_moves), qu'on n'efface et ne modifie jamais (une erreur = une nouvelle ligne).
--   load   : achat de la carte (+)            use    : payé avec la carte en caisse (-)
--   adjust : correction de l'admin (+ ou -)   refund : vente annulée, crédit rendu (+)
-- ============================================================
CREATE TABLE IF NOT EXISTS gift_card_moves (
  id CHAR(36) PRIMARY KEY,
  salon_id CHAR(36) NOT NULL,
  gift_card_id CHAR(36) NOT NULL,
  kind VARCHAR(10) NOT NULL,
  amount_cents INT NOT NULL,
  label VARCHAR(255) NULL,
  by_name VARCHAR(100) NULL,
  sale_id CHAR(36) NULL,
  queue_id CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_gcm_card (gift_card_id, created_at),
  KEY idx_gcm_sale (sale_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Complément payé par carte bancaire : la part « carte cadeau » est gardée quelques minutes, le temps que le terminal réponde
-- (id = numéro de la demande d'encaissement de la caisse).
CREATE TABLE IF NOT EXISTS gift_card_holds (
  id VARCHAR(64) PRIMARY KEY,
  gift_card_id CHAR(36) NOT NULL,
  amount_cents INT NOT NULL,
  expires_at DATETIME NOT NULL,
  KEY idx_gch_card (gift_card_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Vente : part payée avec une carte cadeau. total_price_cents reste l'argent ENCAISSÉ (la carte a déjà été comptée à son achat).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sales' AND column_name = 'gift_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE sales ADD COLUMN gift_cents INT NOT NULL DEFAULT 0, ADD COLUMN gift_card_id CHAR(36) NULL, ADD COLUMN gift_left_cents INT NULL, ADD COLUMN gift_sold_cents INT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
-- Ligne : part payée avec la carte (total de la ligne). Prix réel de la ligne = unit_price_cents * quantity + gift_cents.
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sale_items' AND column_name = 'gift_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE sale_items ADD COLUMN gift_cents INT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
-- Rendez-vous réservé avec la carte : montant mis de côté (rendu tout seul si le RDV est annulé ou si le client ne vient pas).
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'gift_hold_cents');
SET @sql := IF(@c = 0, 'ALTER TABLE appointments ADD COLUMN gift_hold_cents INT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cash_closings' AND column_name = 'gift_json');
SET @sql := IF(@c = 0, 'ALTER TABLE cash_closings ADD COLUMN gift_json TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Cartes d'avant : tout leur montant devient du crédit (même code). Une carte déjà utilisée repart à 0 €. Rejouable sans effet.
INSERT INTO gift_card_moves (id, salon_id, gift_card_id, kind, amount_cents, label, sale_id, queue_id, created_at)
  SELECT UUID(), g.salon_id, g.id, 'use', -g.amount_cents, 'Carte utilisée (ancien fonctionnement)', NULL, g.used_queue_id, g.used_at
  FROM gift_cards g WHERE g.used_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM gift_card_moves m WHERE m.gift_card_id = g.id);
INSERT INTO gift_card_moves (id, salon_id, gift_card_id, kind, amount_cents, label, sale_id, created_at)
  SELECT UUID(), g.salon_id, g.id, 'load', g.amount_cents, 'Achat de la carte', g.sale_id, g.created_at
  FROM gift_cards g WHERE NOT EXISTS (SELECT 1 FROM gift_card_moves m WHERE m.gift_card_id = g.id AND m.kind = 'load');
-- RDV déjà pris avec une carte (elle était bloquée en entier) : son montant est mis de côté pour ce RDV.
UPDATE appointments a JOIN gift_cards g ON g.pending_appointment_id = a.id
  SET a.gift_hold_cents = g.amount_cents WHERE a.gift_hold_cents IS NULL AND g.used_at IS NULL;
UPDATE gift_cards SET pending_appointment_id = NULL WHERE pending_appointment_id IS NOT NULL;

-- ============================================================
-- Une seule carte cadeau par bénéficiaire : un nouvel achat s'ajoute sur sa carte. Une carte regroupée garde son code, qui mène à
-- la carte qui a reçu son crédit (merged_into). Mouvement « merge » : le même montant sort d'une carte et entre sur l'autre.
-- À l'ajout de la colonne SEULEMENT (une fois) : les cartes actives au même email ET au même nom sont regroupées dans la plus ancienne.
-- ============================================================
SET @c := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'gift_cards' AND column_name = 'merged_into');
SET @gift_merge_once := IF(@c = 0, 1, 0);
SET @sql := IF(@c = 0, 'ALTER TABLE gift_cards ADD COLUMN merged_into CHAR(36) NULL, ADD KEY idx_gc_merged (merged_into)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
UPDATE gift_cards g JOIN (
    SELECT salon_id, LOWER(TRIM(recipient_email)) AS e, LOWER(TRIM(recipient_name)) AS n, SUBSTRING(MIN(CONCAT(DATE_FORMAT(created_at, '%Y%m%d%H%i%s'), id)), 15) AS target
    FROM gift_cards WHERE used_at IS NULL AND voided_at IS NULL AND merged_into IS NULL AND TRIM(recipient_email) <> ''
    GROUP BY 1, 2, 3 HAVING COUNT(*) > 1) t
  ON t.salon_id = g.salon_id AND t.e = LOWER(TRIM(g.recipient_email)) AND t.n = LOWER(TRIM(g.recipient_name))
  SET g.merged_into = t.target
  WHERE @gift_merge_once = 1 AND g.used_at IS NULL AND g.voided_at IS NULL AND g.merged_into IS NULL AND g.id <> t.target;
-- Suite du regroupement, rejouable sans effet : crédit, puis RDV et passages, puis repère « carte terminée ».
INSERT INTO gift_card_moves (id, salon_id, gift_card_id, kind, amount_cents, label)
  SELECT UUID(), x.salon_id, IF(d.side = 1, x.id, x.merged_into), 'merge', IF(d.side = 1, -x.n, x.n), 'Regroupée'
  FROM (SELECT g.id, g.salon_id, g.merged_into, SUM(m.amount_cents) AS n FROM gift_cards g JOIN gift_card_moves m ON m.gift_card_id = g.id
        WHERE g.merged_into IS NOT NULL GROUP BY g.id, g.salon_id, g.merged_into HAVING SUM(m.amount_cents) > 0) x
  JOIN (SELECT 1 AS side UNION ALL SELECT 2) d;
UPDATE appointments a JOIN gift_cards g ON g.id = a.gift_card_id SET a.gift_card_id = g.merged_into WHERE g.merged_into IS NOT NULL;
UPDATE queue q JOIN gift_cards g ON g.id = q.gift_card_id SET q.gift_card_id = g.merged_into WHERE g.merged_into IS NOT NULL;
UPDATE gift_cards SET used_at = NOW() WHERE merged_into IS NOT NULL AND used_at IS NULL;

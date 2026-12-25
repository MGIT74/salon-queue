// Parcours public (aucune session) — maquette-accueil.html, validé :
//   accueil plein écran → tous les salons (GET /api/directory) → le salon,
//   avec la connexion Client ou Espace manager. Depuis le salon : créer un
//   compte client (formulaire existant), Mon poste (code PIN existant).
// Une fois connecté, RootNavigator ouvre seul le bon espace.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, View } from 'react-native';
import { DirectorySalon, fetchDirectory } from '../api/endpoints';
import { ApiError } from '../api/transport';
import { ClientLoginScreen } from './client/ClientLoginScreen';
import { PostePinScreen } from './poste/PostePinScreen';
import { WelcomeScreen } from './public/WelcomeScreen';
import { SalonsScreen } from './public/SalonsScreen';
import { SalonScreen } from './public/SalonScreen';
import { useNeutral } from '../theme/neutral';
import { pushRecent, readFavorites, readRecents, toggleFavorite } from '../utils/salonPrefs';

type Step =
  | { k: 'welcome' }
  | { k: 'salons' }
  | { k: 'salon'; salon: DirectorySalon }
  | { k: 'signup'; salon: DirectorySalon }
  | { k: 'poste'; salon: DirectorySalon };

// L'accueil plein écran n'est montré qu'une fois par lancement.
let welcomeShown = false;

export function PublicEntryScreen() {
  const n = useNeutral();
  const [step, setStep] = useState<Step>(welcomeShown ? { k: 'salons' } : { k: 'welcome' });
  const [salons, setSalons] = useState<DirectorySalon[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [recents, setRecents] = useState<string[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    fetchDirectory()
      .then((r) => setSalons(r.items ?? []))
      .catch((e) => setError(e instanceof ApiError && e.status === 404
        ? 'La liste des salons n\'est pas encore disponible sur ce serveur.'
        : 'Impossible de charger les salons. Vérifiez votre connexion.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
    void readRecents().then(setRecents);
    void readFavorites().then(setFavorites);
  }, [load]);

  // Petite transition à chaque changement d'écran (fondu + montée).
  const anim = useRef(new Animated.Value(1)).current;
  const go = (next: Step) => {
    anim.setValue(0);
    setStep(next);
    Animated.timing(anim, { toValue: 1, duration: 320, easing: Easing.bezier(0.2, 0.9, 0.3, 1), useNativeDriver: true }).start();
  };

  const open = (s: DirectorySalon) => {
    void pushRecent(s.slug).then(setRecents);
    go({ k: 'salon', salon: s });
  };
  const toggleFav = (slug: string) => void toggleFavorite(slug).then(setFavorites);

  let screen: React.ReactNode;
  if (step.k === 'welcome') {
    screen = <WelcomeScreen salons={salons} onFind={() => { welcomeShown = true; go({ k: 'salons' }); }} />;
  } else if (step.k === 'salons') {
    screen = <SalonsScreen salons={salons} error={error} loading={loading} recents={recents} favorites={favorites} onRefresh={load} onOpen={open} onToggleFav={toggleFav} />;
  } else if (step.k === 'salon') {
    const s = step.salon;
    screen = (
      <SalonScreen salon={s} fav={favorites.includes(s.slug)} onBack={() => go({ k: 'salons' })} onToggleFav={() => toggleFav(s.slug)}
        onSignup={() => go({ k: 'signup', salon: s })} onPoste={() => go({ k: 'poste', salon: s })} />
    );
  } else if (step.k === 'signup') {
    screen = <ClientLoginScreen initialSlug={step.salon.slug} startPanel="signup" onBack={() => go({ k: 'salon', salon: step.salon })} />;
  } else {
    screen = <PostePinScreen initialSlug={step.salon.slug} onBack={() => go({ k: 'salon', salon: step.salon })} />;
  }

  return (
    <View style={{ flex: 1, backgroundColor: n.bg }}>
      <Animated.View style={{ flex: 1, opacity: anim, transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [18, 0] }) }] }}>
        {screen}
      </Animated.View>
    </View>
  );
}

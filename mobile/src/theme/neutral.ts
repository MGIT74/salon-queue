// Palette NEUTRE noir & blanc de l'accueil public (maquette-accueil.html) :
// le blanc est l'accent en sombre, le noir en clair — aucune couleur vive.
import { useColorScheme } from 'react-native';

export type Neutral = {
  dark: boolean;
  bg: string; card: string; line: string; ink: string; grey: string;
  acc: string; accInk: string; ph1: string; ph2: string; glass: string;
};

const DARK: Neutral = { dark: true, bg: '#0a0a0a', card: '#161616', line: '#2a2a2a', ink: '#fafafa', grey: '#8e8e93', acc: '#fafafa', accInk: '#0a0a0a', ph1: '#2b2b2b', ph2: '#1a1a1a', glass: 'rgba(30,30,30,0.72)' };
const LIGHT: Neutral = { dark: false, bg: '#f4f4f2', card: '#ffffff', line: '#e2e2df', ink: '#0a0a0a', grey: '#6e6e73', acc: '#0a0a0a', accInk: '#fafafa', ph1: '#d9d9d6', ph2: '#c4c4c0', glass: 'rgba(255,255,255,0.75)' };

export function useNeutral(): Neutral {
  return useColorScheme() === 'light' ? LIGHT : DARK;
}

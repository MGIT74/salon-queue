// Salons récents et favoris de l'annuaire — gardés sur le téléphone seulement.
import * as SecureStore from 'expo-secure-store';

const RECENT = 'tbo.directory.recent';
const FAV = 'tbo.directory.fav';

async function readList(key: string): Promise<string[]> {
  try {
    const raw = await SecureStore.getItemAsync(key);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export const readRecents = () => readList(RECENT);
export const readFavorites = () => readList(FAV);

/** Le salon ouvert passe en tête des récents (8 au plus). */
export async function pushRecent(slug: string): Promise<string[]> {
  const next = [slug, ...(await readRecents()).filter((s) => s !== slug)].slice(0, 8);
  await SecureStore.setItemAsync(RECENT, JSON.stringify(next));
  return next;
}

export async function toggleFavorite(slug: string): Promise<string[]> {
  const cur = await readFavorites();
  const next = cur.includes(slug) ? cur.filter((s) => s !== slug) : [slug, ...cur];
  await SecureStore.setItemAsync(FAV, JSON.stringify(next));
  return next;
}

const INTRO = 'tbo.intro.seen';
export async function introSeen(): Promise<boolean> {
  try { return (await SecureStore.getItemAsync(INTRO)) === '1'; } catch { return false; }
}
export async function markIntroSeen(): Promise<void> {
  try { await SecureStore.setItemAsync(INTRO, '1'); } catch { /* sans effet */ }
}

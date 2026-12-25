// Tous les salons (maquette-accueil.html ③) : recherche en pilule, filtres
// Tous / Récents / Favoris, dernier salon visité en vedette, grille de photos.
// Données : GET /api/directory (infos publiques). Récents / favoris : téléphone.
import React, { useMemo, useState } from 'react';
import { Image, RefreshControl, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Ionicons } from '@expo/vector-icons';
import { DirectorySalon, absoluteUrl } from '../../api/endpoints';
import { FadeBottom } from '../../components/FadeBottom';
import { Neutral, useNeutral } from '../../theme/neutral';
import { useLayout } from '../../hooks/useLayout';

type Filter = 'all' | 'recent' | 'fav';
const norm = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const salonInitials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '•';

export function SalonsScreen({ salons, error, loading, recents, favorites, onRefresh, onOpen, onToggleFav }: {
  salons: DirectorySalon[] | null; error: string; loading: boolean;
  recents: string[]; favorites: string[];
  onRefresh: () => void; onOpen: (s: DirectorySalon) => void; onToggleFav: (slug: string) => void;
}) {
  const n = useNeutral();
  const st = stylesFor(n);
  const insets = useSafeAreaInsets();
  const { isTablet, width } = useLayout();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');

  const bySlug = useMemo(() => new Map((salons ?? []).map((s) => [s.slug, s])), [salons]);
  const list = useMemo(() => {
    const k = norm(q.trim());
    let base = salons ?? [];
    if (filter === 'recent') base = recents.map((r) => bySlug.get(r)).filter((x): x is DirectorySalon => !!x);
    if (filter === 'fav') base = base.filter((s) => favorites.includes(s.slug));
    return base.filter((s) => !k || norm(s.name).includes(k) || norm(s.address).includes(k));
  }, [salons, q, filter, recents, favorites, bySlug]);
  const featured = filter === 'all' && !q.trim() && recents[0] ? bySlug.get(recents[0]) : undefined;

  const cols = isTablet ? (width > 1000 ? 4 : 3) : 2;
  const gap = 12;
  const pad = 18;
  const tileW = (Math.min(width, 1100) - pad * 2 - gap * (cols - 1)) / cols;

  return (
    <View style={[st.wrap, { paddingTop: insets.top }]}>
      <StatusBar style={n.dark ? 'light' : 'dark'} />
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: pad, paddingBottom: insets.bottom + 40, maxWidth: 1100, width: '100%', alignSelf: 'center' }}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={loading && !!salons} onRefresh={onRefresh} tintColor={n.grey} />}
      >
        <View style={st.hello}>
          <View style={st.mark}><Ionicons name="cut-outline" size={22} color={n.accInk} /></View>
          <Text style={st.helloTxt}>Choisissez{'\n'}votre salon</Text>
        </View>

        <View style={st.search}>
          <Ionicons name="search" size={18} color={n.grey} />
          <TextInput style={st.searchInput} value={q} onChangeText={setQ} placeholder="Nom du salon, ville…" placeholderTextColor={n.grey}
            autoCorrect={false} autoCapitalize="none" clearButtonMode="while-editing" returnKeyType="search" />
        </View>

        <View style={st.chips}>
          {([['all', 'Tous', 'grid-outline'], ['recent', 'Récents', 'time-outline'], ['fav', 'Favoris', 'heart-outline']] as const).map(([k, label, icon]) => (
            <TouchableOpacity key={k} style={[st.chip, filter === k && st.chipOn]} onPress={() => setFilter(k)} accessibilityRole="button" accessibilityState={{ selected: filter === k }}>
              <Ionicons name={icon} size={16} color={filter === k ? n.accInk : n.ink} />
              <Text style={[st.chipTxt, filter === k && { color: n.accInk, fontWeight: '600' }]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {featured ? (
          <TouchableOpacity activeOpacity={0.9} onPress={() => onOpen(featured)} style={st.feat} accessibilityRole="button" accessibilityLabel={`Entrer dans ${featured.name}`}>
            <Photo n={n} uri={absoluteUrl(featured.photo_url)} label={featured.name} />
            <FadeBottom height="75%" color="#000" to={0.75} />
            <View style={st.featInfo}>
              <Text style={st.featKicker}>DERNIER VISITÉ</Text>
              <Text style={st.featName} numberOfLines={1}>{featured.name}</Text>
              {featured.address ? <Text style={st.featAddr} numberOfLines={1}>{featured.address}</Text> : null}
            </View>
            <View style={st.enter}>
              <Text style={st.enterTxt}>Entrer</Text>
              <View style={st.enterDot}><Ionicons name="arrow-forward" size={14} color="#fff" /></View>
            </View>
          </TouchableOpacity>
        ) : null}

        <View style={st.h2}>
          <Text style={st.h2Txt}>{filter === 'recent' ? 'Récents' : filter === 'fav' ? 'Favoris' : 'Tous les salons'}</Text>
          {salons ? <Text style={st.h2Count}>{list.length} salon{list.length > 1 ? 's' : ''}</Text> : null}
        </View>

        {error && !salons ? (
          <View style={st.empty}>
            <Text style={st.emptyTxt}>{error}</Text>
            <TouchableOpacity style={st.retry} onPress={onRefresh} accessibilityRole="button"><Text style={st.retryTxt}>Réessayer</Text></TouchableOpacity>
          </View>
        ) : !salons ? (
          <View style={st.grid}>
            {Array.from({ length: cols * 2 }, (_, i) => <View key={i} style={[st.tile, { width: tileW, opacity: 0.6 }]}><View style={[st.tilePh, { backgroundColor: n.ph2 }]} /><View style={{ height: 46 }} /></View>)}
          </View>
        ) : list.length === 0 ? (
          <View style={st.empty}>
            <Text style={st.emptyTxt}>{filter === 'fav' ? 'Touchez le cœur d\'un salon pour le retrouver ici.' : filter === 'recent' ? 'Les salons que vous ouvrez apparaîtront ici.' : `Aucun salon pour « ${q} ».`}</Text>
          </View>
        ) : (
          <View style={st.grid}>
            {list.map((s) => {
              const fav = favorites.includes(s.slug);
              const logo = absoluteUrl(s.logo_url);
              return (
                <TouchableOpacity key={s.slug} style={[st.tile, { width: tileW }]} activeOpacity={0.85} onPress={() => onOpen(s)} accessibilityRole="button" accessibilityLabel={s.name}>
                  <View style={st.tilePh}>
                    <Photo n={n} uri={absoluteUrl(s.photo_url)} label={s.name} small />
                    <TouchableOpacity style={st.favBtn} onPress={() => onToggleFav(s.slug)} hitSlop={8} accessibilityRole="button" accessibilityLabel={fav ? 'Retirer des favoris' : 'Ajouter aux favoris'}>
                      <Ionicons name={fav ? 'heart' : 'heart-outline'} size={15} color="#fff" />
                    </TouchableOpacity>
                    <View style={st.logo}>
                      {logo ? <Image source={{ uri: logo }} style={st.logoImg} resizeMode="cover" /> : <Text style={st.logoTxt}>{salonInitials(s.name)}</Text>}
                    </View>
                  </View>
                  <Text style={st.tileName} numberOfLines={1}>{s.name}</Text>
                  <Text style={st.tileAddr} numberOfLines={1}>{s.address || ' '}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

/** Photo du salon, ou à défaut un fond neutre avec ses initiales. */
export function Photo({ n, uri, label, small }: { n: Neutral; uri: string | null; label: string; small?: boolean }) {
  if (uri) return <Image source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="cover" />;
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: n.ph2, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }]}>
      <View style={{ position: 'absolute', width: '140%', aspectRatio: 1, borderRadius: 9999, backgroundColor: n.ph1, top: '-70%', left: '-30%' }} />
      <Text style={{ color: n.dark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.14)', fontSize: small ? 34 : 64, fontWeight: '800', letterSpacing: 2 }}>{salonInitials(label)}</Text>
    </View>
  );
}

const stylesFor = (n: Neutral) =>
  StyleSheet.create({
    wrap: { flex: 1, backgroundColor: n.bg },
    hello: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 10, marginBottom: 16 },
    mark: { width: 46, height: 46, borderRadius: 23, backgroundColor: n.acc, alignItems: 'center', justifyContent: 'center' },
    helloTxt: { color: n.ink, fontSize: 25, fontWeight: '600', letterSpacing: -0.5, lineHeight: 29 },
    search: { flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: n.card, borderRadius: 99, paddingHorizontal: 16, marginBottom: 14 },
    searchInput: { flex: 1, color: n.ink, fontSize: 16, paddingVertical: 13 },
    chips: { flexDirection: 'row', gap: 8, marginBottom: 18 },
    chip: { flexDirection: 'row', alignItems: 'center', gap: 7, borderRadius: 99, paddingVertical: 9, paddingHorizontal: 15, backgroundColor: n.card },
    chipOn: { backgroundColor: n.acc },
    chipTxt: { color: n.ink, fontSize: 14.5, fontWeight: '500' },
    feat: { height: 180, borderRadius: 26, overflow: 'hidden', marginBottom: 22, backgroundColor: n.ph2 },
    featInfo: { position: 'absolute', left: 18, right: 130, bottom: 16 },
    featKicker: { color: 'rgba(255,255,255,0.75)', fontSize: 11.5, letterSpacing: 2 },
    featName: { color: '#fff', fontSize: 24, fontWeight: '700', letterSpacing: -0.4, marginTop: 2 },
    featAddr: { color: 'rgba(255,255,255,0.8)', fontSize: 13 },
    enter: { position: 'absolute', right: 16, bottom: 16, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#fff', borderRadius: 99, paddingVertical: 7, paddingLeft: 15, paddingRight: 7 },
    enterTxt: { color: '#0a0a0a', fontSize: 14, fontWeight: '600' },
    enterDot: { width: 28, height: 28, borderRadius: 14, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center' },
    h2: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginHorizontal: 2, marginBottom: 12 },
    h2Txt: { color: n.ink, fontSize: 19, fontWeight: '600', letterSpacing: -0.3 },
    h2Count: { color: n.grey, fontSize: 14 },
    grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
    tile: { backgroundColor: n.card, borderRadius: 22, padding: 6 },
    tilePh: { height: 124, borderRadius: 17, overflow: 'hidden', backgroundColor: n.ph2 },
    favBtn: { position: 'absolute', top: 8, right: 8, width: 30, height: 30, borderRadius: 15, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center' },
    logo: { position: 'absolute', left: 8, bottom: 8, width: 32, height: 32, borderRadius: 9, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
    logoImg: { width: '100%', height: '100%' },
    logoTxt: { color: '#0a0a0a', fontSize: 11, fontWeight: '800' },
    tileName: { color: n.ink, fontSize: 15, fontWeight: '600', letterSpacing: -0.2, marginTop: 9, marginHorizontal: 6 },
    tileAddr: { color: n.grey, fontSize: 12, marginTop: 1, marginBottom: 7, marginHorizontal: 6 },
    empty: { alignItems: 'center', paddingVertical: 40, gap: 14 },
    emptyTxt: { color: n.grey, fontSize: 15, textAlign: 'center', lineHeight: 21, paddingHorizontal: 20 },
    retry: { backgroundColor: n.acc, borderRadius: 99, paddingVertical: 11, paddingHorizontal: 20 },
    retryTxt: { color: n.accInk, fontSize: 15, fontWeight: '600' },
  });

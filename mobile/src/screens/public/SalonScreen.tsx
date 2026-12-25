// Le salon choisi + connexion (maquette-accueil.html ④ ⑤) : grande photo,
// nom, adresse, Appeler / Itinéraire / Site, puis la carte de connexion avec
// deux pilules : Client (compte client DE CE salon) et Espace manager (compte
// gérant ; refusé s'il ne gère pas ce salon). Liens existants conservés :
// mot de passe oublié, créer un compte, réserver sans compte, Mon poste (PIN).
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { DirectorySalon, SalonPublicResponse, absoluteUrl, fetchSalonPublic, fetchSignupStatus } from '../../api/endpoints';
import { ApiError, apiBaseUrl } from '../../api/transport';
import { useAuth } from '../../auth/AuthContext';
import { FadeBottom, FadeTop } from '../../components/FadeBottom';
import { Neutral, useNeutral } from '../../theme/neutral';
import { Photo } from './SalonsScreen';

type Mode = 'client' | 'manager';

function errText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.needsEmailVerification) return 'Confirmez d\'abord votre email (lien reçu à l\'inscription).';
    if (e.status === 401) return 'Email ou mot de passe incorrect.';
    if (e.retryAfterSeconds) return `Trop d'essais. Réessayez dans ${Math.ceil(e.retryAfterSeconds / 60)} min.`;
    return e.message;
  }
  return 'Connexion impossible. Vérifiez votre réseau.';
}

export function SalonScreen({ salon, fav, onBack, onToggleFav, onSignup, onPoste }: {
  salon: DirectorySalon; fav: boolean;
  onBack: () => void; onToggleFav: () => void; onSignup: () => void; onPoste: () => void;
}) {
  const n = useNeutral();
  const st = stylesFor(n);
  const insets = useSafeAreaInsets();
  const { loginClient, loginAdmin } = useAuth();
  const [info, setInfo] = useState<SalonPublicResponse | null>(null);
  const [mode, setMode] = useState<Mode>('client');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [salonSignup, setSalonSignup] = useState(false);
  const segX = useRef(new Animated.Value(0)).current;
  const [segW, setSegW] = useState(0);
  const pass = useRef<React.ComponentRef<typeof TextInput>>(null);

  useEffect(() => {
    let alive = true;
    fetchSalonPublic(salon.slug).then((r) => alive && setInfo(r)).catch(() => undefined);
    fetchSignupStatus().then((r) => alive && setSalonSignup(r.enabled === true)).catch(() => undefined);
    return () => { alive = false; };
  }, [salon.slug]);

  const pick = (m: Mode) => {
    if (m === mode) return;
    setMode(m);
    setErr('');
    void Haptics.selectionAsync().catch(() => undefined);
    Animated.spring(segX, { toValue: m === 'client' ? 0 : 1, useNativeDriver: true, damping: 20, stiffness: 240 }).start();
  };

  const submit = async () => {
    if (busy) return;
    if (!email.trim() || !password) { setErr('Entrez votre email et votre mot de passe.'); return; }
    setBusy(true);
    setErr('');
    try {
      if (mode === 'client') await loginClient(salon.slug, email, password);
      else await loginAdmin(email, password, salon.slug);
      // Connecté : l'app ouvre toute seule l'espace client ou le Dashboard.
    } catch (e) {
      setErr(errText(e));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const base = apiBaseUrl().replace(/\/+$/, '');
  const phone = info?.legal?.phone?.trim() || '';
  const website = info?.website_url || salon.website_url || info?.legal?.website || '';
  const address = salon.address || info?.legal?.address || '';
  const photo = absoluteUrl(salon.photo_url) ?? absoluteUrl(info?.login_image_url);

  return (
    <KeyboardAvoidingView style={st.wrap} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 30 }} keyboardShouldPersistTaps="handled" bounces>
        <View style={st.hero}>
          <Photo n={n} uri={photo} label={salon.name} />
          <FadeTop height={130} color="#000" opacity={0.5} />
          <FadeBottom height="55%" color={n.bg} />
          <View style={[st.topBar, { top: insets.top + 8 }]}>
            <TouchableOpacity style={st.circle} onPress={onBack} accessibilityRole="button" accessibilityLabel="Retour aux salons"><Ionicons name="chevron-back" size={21} color="#fff" /></TouchableOpacity>
            <TouchableOpacity style={st.circle} onPress={onToggleFav} accessibilityRole="button" accessibilityLabel={fav ? 'Retirer des favoris' : 'Ajouter aux favoris'}><Ionicons name={fav ? 'heart' : 'heart-outline'} size={20} color="#fff" /></TouchableOpacity>
          </View>
        </View>

        <View style={st.body}>
          <Text style={st.name}>{salon.name}</Text>
          {address ? (
            <View style={st.addrRow}><Ionicons name="location-outline" size={15} color={n.grey} /><Text style={st.addr}>{address}</Text></View>
          ) : null}
          <View style={st.meta}>
            {phone ? <MetaPill n={n} icon="call-outline" label="Appeler" onPress={() => void Linking.openURL(`tel:${phone.replace(/[^\d+]/g, '')}`)} /> : null}
            {address ? <MetaPill n={n} icon="navigate-outline" label="Itinéraire" onPress={() => void Linking.openURL(`${Platform.OS === 'ios' ? 'https://maps.apple.com/?q=' : 'https://www.google.com/maps/search/?api=1&query='}${encodeURIComponent(address)}`)} /> : null}
            {website ? <MetaPill n={n} icon="globe-outline" label="Site" onPress={() => void Linking.openURL(/^https?:/i.test(website) ? website : `https://${website}`)} /> : null}
          </View>

          <View style={st.auth}>
            <View style={st.seg} onLayout={(e) => setSegW((e.nativeEvent.layout.width - 8) / 2)}>
              {segW ? <Animated.View style={[st.segThumb, { width: segW, transform: [{ translateX: segX.interpolate({ inputRange: [0, 1], outputRange: [0, segW] }) }] }]} /> : null}
              {([['client', 'Client', 'person-outline'], ['manager', 'Espace manager', 'grid-outline']] as const).map(([m, label, icon]) => (
                <TouchableOpacity key={m} style={st.segBtn} onPress={() => pick(m)} accessibilityRole="tab" accessibilityState={{ selected: mode === m }}>
                  <Ionicons name={icon} size={16} color={mode === m ? n.accInk : n.grey} />
                  <Text style={[st.segTxt, mode === m && { color: n.accInk }]}>{label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={st.field}>
              <Ionicons name="mail-outline" size={17} color={n.grey} />
              <TextInput style={st.input} value={email} onChangeText={(v) => { setEmail(v); setErr(''); }} placeholder="Email" placeholderTextColor={n.grey}
                keyboardType="email-address" autoCapitalize="none" autoCorrect={false} textContentType="emailAddress" autoComplete="email"
                returnKeyType="next" onSubmitEditing={() => pass.current?.focus()} />
            </View>
            <View style={st.field}>
              <Ionicons name="lock-closed-outline" size={17} color={n.grey} />
              <TextInput ref={pass} style={st.input} value={password} onChangeText={(v) => { setPassword(v); setErr(''); }} placeholder="Mot de passe" placeholderTextColor={n.grey}
                secureTextEntry={!show} autoCapitalize="none" autoCorrect={false} textContentType="password" autoComplete="password"
                returnKeyType="go" onSubmitEditing={() => void submit()} />
              <TouchableOpacity onPress={() => setShow(!show)} hitSlop={8} accessibilityRole="button"><Text style={st.eye}>{show ? 'Masquer' : 'Afficher'}</Text></TouchableOpacity>
            </View>
            {err ? <Text style={st.err}>{err}</Text> : null}
            <TouchableOpacity style={[st.cta, busy && { opacity: 0.6 }]} disabled={busy} onPress={() => void submit()} activeOpacity={0.85} accessibilityRole="button">
              <Text style={st.ctaTxt}>{busy ? 'Connexion…' : mode === 'client' ? 'Se connecter' : 'Accéder au Dashboard'}</Text>
              {!busy ? <Ionicons name="arrow-forward" size={17} color={n.accInk} /> : null}
            </TouchableOpacity>
            <View style={st.links}>
              <TouchableOpacity hitSlop={6} onPress={() => void Linking.openURL(mode === 'client' ? `${base}/compte.html?salon=${encodeURIComponent(salon.slug)}` : `${base}/forgot-password.html`)}>
                <Text style={st.linkGrey}>Mot de passe oublié ?</Text>
              </TouchableOpacity>
              {mode === 'client' ? (
                <TouchableOpacity hitSlop={6} onPress={onSignup}><Text style={st.link}>Créer un compte</Text></TouchableOpacity>
              ) : salonSignup ? (
                <TouchableOpacity hitSlop={6} onPress={() => void Linking.openURL(`${base}/signup.html`)}><Text style={st.link}>Créer mon salon</Text></TouchableOpacity>
              ) : null}
            </View>
          </View>

          {mode === 'client' ? (
            <TouchableOpacity style={st.ghost} onPress={() => void Linking.openURL(`${base}/rdv.html?salon=${encodeURIComponent(salon.slug)}`)} accessibilityRole="button">
              <Ionicons name="calendar-outline" size={17} color={n.ink} />
              <Text style={st.ghostTxt}>Réserver sans compte</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity onPress={onPoste} accessibilityRole="button" style={{ alignSelf: 'center', marginTop: 16 }}>
              <Text style={st.under}>Coiffeur du salon ? <Text style={st.underB}>Mon poste (code PIN)</Text></Text>
            </TouchableOpacity>
          )}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function MetaPill({ n, icon, label, onPress }: { n: Neutral; icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void }) {
  return (
    <TouchableOpacity onPress={onPress} accessibilityRole="button" style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: n.card, borderRadius: 99, paddingVertical: 8, paddingHorizontal: 13 }}>
      <Ionicons name={icon} size={15} color={n.ink} />
      <Text style={{ color: n.ink, fontSize: 13.5, fontWeight: '500' }}>{label}</Text>
    </TouchableOpacity>
  );
}

const stylesFor = (n: Neutral) =>
  StyleSheet.create({
    wrap: { flex: 1, backgroundColor: n.bg },
    hero: { height: 320, backgroundColor: n.ph2, overflow: 'hidden' },
    topBar: { position: 'absolute', left: 18, right: 18, flexDirection: 'row', justifyContent: 'space-between' },
    circle: { width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center', justifyContent: 'center' },
    body: { marginTop: -40, paddingHorizontal: 16, maxWidth: 560, width: '100%', alignSelf: 'center' },
    name: { color: n.ink, fontSize: 27, fontWeight: '600', letterSpacing: -0.6, marginHorizontal: 4 },
    addrRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4, marginHorizontal: 4 },
    addr: { color: n.grey, fontSize: 14, flexShrink: 1 },
    meta: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 14, marginBottom: 16, marginHorizontal: 4 },
    auth: { backgroundColor: n.card, borderRadius: 26, padding: 14 },
    seg: { flexDirection: 'row', backgroundColor: n.bg, borderRadius: 99, padding: 4, marginBottom: 12 },
    segThumb: { position: 'absolute', top: 4, bottom: 4, left: 4, borderRadius: 99, backgroundColor: n.acc },
    segBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingVertical: 10 },
    segTxt: { color: n.grey, fontSize: 15, fontWeight: '600' },
    field: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: n.bg, borderRadius: 99, paddingHorizontal: 18, marginBottom: 9 },
    input: { flex: 1, color: n.ink, fontSize: 16, paddingVertical: 14 },
    eye: { color: n.ink, fontSize: 13, fontWeight: '600', opacity: 0.8 },
    err: { color: n.dark ? '#ff8a80' : '#c4001b', fontSize: 14, marginHorizontal: 8, marginBottom: 8 },
    cta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, backgroundColor: n.acc, borderRadius: 99, paddingVertical: 15, marginTop: 3 },
    ctaTxt: { color: n.accInk, fontSize: 16.5, fontWeight: '700' },
    links: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 12, marginHorizontal: 6 },
    linkGrey: { color: n.grey, fontSize: 14 },
    link: { color: n.ink, fontSize: 14, fontWeight: '600' },
    ghost: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderWidth: 1, borderColor: n.line, borderRadius: 99, paddingVertical: 13, marginTop: 12 },
    ghostTxt: { color: n.ink, fontSize: 15, fontWeight: '600' },
    under: { color: n.grey, fontSize: 14, textAlign: 'center' },
    underB: { color: n.ink, fontWeight: '600', textDecorationLine: 'underline' },
  });

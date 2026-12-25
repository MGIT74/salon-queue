// Accueil plein écran (maquette-accueil.html ②) : photo plein écran (image de
// connexion de la plateforme, réglée dans le Super Admin), assombrie vers le
// bas, phrase d'accueil et gros bouton blanc « Trouver mon salon ».
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Image, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Ionicons } from '@expo/vector-icons';
import { FadeBottom, FadeTop } from '../../components/FadeBottom';
import { DirectorySalon, absoluteUrl, fetchSalonPublic } from '../../api/endpoints';

export function WelcomeScreen({ salons, onFind }: { salons: DirectorySalon[] | null; onFind: () => void }) {
  const insets = useSafeAreaInsets();
  const [photo, setPhoto] = useState<string | null>(null);
  const zoom = useRef(new Animated.Value(0)).current;
  const up = useRef(new Animated.Value(0)).current;

  // L'image de la plateforme est donnée par /api/settings/public de n'importe quel salon.
  useEffect(() => {
    const first = salons?.[0]?.slug;
    if (!first) return;
    let alive = true;
    fetchSalonPublic(first)
      .then((r) => { if (alive) setPhoto(absoluteUrl(r.platform_login_image_url) ?? absoluteUrl(salons?.[0]?.photo_url)); })
      .catch(() => { if (alive) setPhoto(absoluteUrl(salons?.[0]?.photo_url)); });
    return () => { alive = false; };
  }, [salons]);

  useEffect(() => {
    Animated.timing(zoom, { toValue: 1, duration: 3600, easing: Easing.bezier(0.2, 0.7, 0.2, 1), useNativeDriver: true }).start();
    Animated.timing(up, { toValue: 1, duration: 700, delay: 150, easing: Easing.bezier(0.2, 0.9, 0.3, 1.1), useNativeDriver: true }).start();
  }, [up, zoom]);

  const rise = (d: number) => ({
    opacity: up,
    transform: [{ translateY: up.interpolate({ inputRange: [0, 1], outputRange: [26 + d, 0] }) }],
  });

  return (
    <View style={s.wrap}>
      <StatusBar style="light" />
      <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scale: zoom.interpolate({ inputRange: [0, 1], outputRange: [1.12, 1] }) }] }]}>
        {photo ? (
          <Image source={{ uri: photo }} style={StyleSheet.absoluteFill} resizeMode="cover" />
        ) : (
          <View style={[StyleSheet.absoluteFill, s.fallback]}>
            <View style={s.fallbackGlow} />
          </View>
        )}
      </Animated.View>
      <FadeTop height={140} color="#000" opacity={0.45} />
      <FadeBottom height="62%" color="#0a0a0a" to={0.94} />

      <View style={[s.content, { paddingBottom: insets.bottom + 26 }]}>
        <Animated.Text style={[s.title, rise(0)]}>Votre prochain rendez-vous,{'\n'}à portée de main.</Animated.Text>
        <Animated.View style={rise(10)}>
          <TouchableOpacity style={s.pill} onPress={onFind} activeOpacity={0.85} accessibilityRole="button">
            <Text style={s.pillTxt}>Trouver mon salon</Text>
            <Ionicons name="arrow-forward" size={20} color="#0a0a0a" />
          </TouchableOpacity>
        </Animated.View>
        <Animated.View style={[s.brand, rise(20)]}>
          <View style={s.brandDot}><Ionicons name="cut" size={11} color="#000" /></View>
          <Text style={s.brandTxt}>THE <Text style={{ fontWeight: '800' }}>BARBER</Text> ONE</Text>
        </Animated.View>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: '#0a0a0a', overflow: 'hidden' },
  fallback: { backgroundColor: '#1c1c1c', alignItems: 'center', justifyContent: 'center' },
  fallbackGlow: { width: 420, height: 420, borderRadius: 210, backgroundColor: '#3a3a3a', opacity: 0.6, marginTop: -160 },
  content: { flex: 1, justifyContent: 'flex-end', paddingHorizontal: 26 },
  title: { color: '#fff', fontSize: 30, fontWeight: '600', letterSpacing: -0.8, lineHeight: 35, textAlign: 'center', marginBottom: 28 },
  pill: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12, backgroundColor: '#fff', borderRadius: 99, paddingVertical: 19 },
  pillTxt: { color: '#0a0a0a', fontSize: 17, fontWeight: '600' },
  brand: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 22 },
  brandDot: { width: 18, height: 18, borderRadius: 9, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  brandTxt: { color: '#fff', fontSize: 12, letterSpacing: 3, fontWeight: '300' },
});

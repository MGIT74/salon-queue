// Animation d'ouverture (maquette-accueil.html ①) : halo blanc doux, cercle
// et ciseaux qui apparaissent, « THE BARBER ONE » lettre par lettre, puis
// fondu. 1er lancement ~3 s, ensuite version courte (~1,2 s).
import React, { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNeutral } from '../theme/neutral';
import { introSeen, markIntroSeen } from '../utils/salonPrefs';

const WORD = 'THE BARBER ONE';

export function IntroSplash({ onDone }: { onDone: () => void }) {
  const n = useNeutral();
  const fg = n.dark ? '#fafafa' : '#0a0a0a';
  const v = useRef({
    glow: new Animated.Value(0),
    ring: new Animated.Value(0),
    sci: new Animated.Value(0),
    tag: new Animated.Value(0),
    out: new Animated.Value(0),
  }).current;
  const letters = useMemo(() => WORD.split('').map(() => new Animated.Value(0)), []);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    let alive = true;
    void (async () => {
      const short = await introSeen();
      if (!alive) return;
      const k = short ? 0.4 : 1; // version courte : même chorégraphie, plus rapide
      const ease = Easing.bezier(0.2, 0.9, 0.3, 1.1);
      const at = (ms: number, a: Animated.CompositeAnimation) => Animated.sequence([Animated.delay(ms * k), a]);
      const tm = (val: Animated.Value, ms: number, easing = ease) => Animated.timing(val, { toValue: 1, duration: ms * k, easing, useNativeDriver: true });
      Animated.parallel([
        tm(v.glow, 3200, Easing.bezier(0.2, 0.8, 0.2, 1)),
        at(250, tm(v.ring, 900, Easing.bezier(0.65, 0, 0.35, 1))),
        at(700, tm(v.sci, 700)),
        ...letters.map((l, i) => at(1000 + i * 45, tm(l, 550))),
        at(1750, tm(v.tag, 600)),
        at(2600, tm(v.out, 650, Easing.bezier(0.7, 0, 0.3, 1))),
      ]).start(({ finished }) => {
        if (!finished || !alive) return;
        void markIntroSeen();
        done.current();
      });
    })();
    return () => { alive = false; };
  }, [letters, v]);

  const s = styles;
  return (
    <Animated.View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, s.wrap, { backgroundColor: n.bg },
        { opacity: v.out.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }), transform: [{ scale: v.out.interpolate({ inputRange: [0, 1], outputRange: [1, 1.06] }) }] }]}
    >
      <Animated.View style={[s.glow, { backgroundColor: fg },
        { opacity: v.glow.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0, n.dark ? 0.1 : 0.07, 0] }), transform: [{ scale: v.glow.interpolate({ inputRange: [0, 1], outputRange: [0.2, 1.3] }) }] }]} />
      <View style={s.mark}>
        <Animated.View style={[s.ring2, { borderColor: fg, opacity: v.ring.interpolate({ inputRange: [0, 1], outputRange: [0, 0.25] }), transform: [{ scale: v.ring.interpolate({ inputRange: [0, 1], outputRange: [0.6, 1] }) }] }]} />
        <Animated.View style={[s.ring, { borderColor: fg, opacity: v.ring, transform: [{ scale: v.ring.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1] }) }, { rotate: v.ring.interpolate({ inputRange: [0, 1], outputRange: ['-90deg', '0deg'] }) }] }]} />
        <Animated.View style={{ opacity: v.sci, transform: [{ rotate: v.sci.interpolate({ inputRange: [0, 1], outputRange: ['-45deg', '0deg'] }) }, { scale: v.sci.interpolate({ inputRange: [0, 1], outputRange: [0.6, 1] }) }] }}>
          <Ionicons name="cut-outline" size={42} color={fg} />
        </Animated.View>
      </View>
      <View style={s.word}>
        {WORD.split('').map((ch, i) => (
          <Animated.Text
            key={i}
            style={[s.letter, { color: fg }, i >= 4 && i < 10 && s.bold,
              { opacity: letters[i], transform: [{ translateY: letters[i].interpolate({ inputRange: [0, 1], outputRange: [18, 0] }) }] }]}
          >
            {ch === ' ' ? '  ' : ch}
          </Animated.Text>
        ))}
      </View>
      <Animated.Text style={[s.tag, { color: fg, opacity: v.tag.interpolate({ inputRange: [0, 1], outputRange: [0, 0.55] }) }]}>BARBER · COIFFURE</Animated.Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { zIndex: 1000, alignItems: 'center', justifyContent: 'center' },
  glow: { position: 'absolute', width: 320, height: 320, borderRadius: 160 },
  mark: { width: 112, height: 112, alignItems: 'center', justifyContent: 'center', marginBottom: 22 },
  ring: { position: 'absolute', width: 92, height: 92, borderRadius: 46, borderWidth: 2.6 },
  ring2: { position: 'absolute', width: 108, height: 108, borderRadius: 54, borderWidth: 1 },
  word: { flexDirection: 'row' },
  letter: { fontSize: 26, fontWeight: '300', letterSpacing: 5 },
  bold: { fontWeight: '800' },
  tag: { marginTop: 16, fontSize: 11.5, letterSpacing: 3.5, fontWeight: '600' },
});

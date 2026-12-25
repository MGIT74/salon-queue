// Dégradé vers une couleur en bas d'une photo, sans module natif : bandes
// superposées d'opacité croissante (rendu proche d'un linear-gradient).
import React from 'react';
import { View } from 'react-native';

export function FadeBottom({ height, color, steps = 16, from = 0, to = 1 }: { height: number | `${number}%`; color: string; steps?: number; from?: number; to?: number }) {
  return (
    <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height }}>
      {Array.from({ length: steps }, (_, i) => {
        const k = (i + 1) / steps;
        return <View key={i} style={{ flex: 1, backgroundColor: color, opacity: from + (to - from) * k * k }} />;
      })}
    </View>
  );
}

export function FadeTop({ height, color, opacity = 0.45, steps = 10 }: { height: number; color: string; opacity?: number; steps?: number }) {
  return (
    <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, height }}>
      {Array.from({ length: steps }, (_, i) => {
        const k = 1 - i / steps;
        return <View key={i} style={{ flex: 1, backgroundColor: color, opacity: opacity * k * k }} />;
      })}
    </View>
  );
}

// Dégradé vers une couleur en bas (ou en haut) d'une photo — vrai dégradé
// lisse (expo-linear-gradient), avec plusieurs arrêts en courbe douce pour
// éviter toute ligne visible.
import React from 'react';
import { LinearGradient } from 'expo-linear-gradient';

function rgba(hex: string, a: number): string {
  const h = hex.replace('#', '');
  const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(f.slice(0, 6), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}

/** Arrêts en courbe (ease-in) : transparent → couleur, sans palier visible. */
function stops(color: string, from: number, to: number, count = 10) {
  const colors: string[] = [];
  const locations: number[] = [];
  for (let i = 0; i <= count; i++) {
    const k = i / count;
    const eased = k * k * (3 - 2 * k); // smoothstep
    colors.push(rgba(color, from + (to - from) * eased));
    locations.push(k);
  }
  return { colors, locations };
}

export function FadeBottom({ height, color, from = 0, to = 1 }: { height: number | `${number}%`; color: string; from?: number; to?: number }) {
  const g = stops(color, from, to);
  return (
    <LinearGradient
      pointerEvents="none"
      colors={g.colors as [string, string, ...string[]]}
      locations={g.locations as [number, number, ...number[]]}
      style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height }}
    />
  );
}

export function FadeTop({ height, color, opacity = 0.45 }: { height: number; color: string; opacity?: number }) {
  const g = stops(color, opacity, 0);
  return (
    <LinearGradient
      pointerEvents="none"
      colors={g.colors as [string, string, ...string[]]}
      locations={g.locations as [number, number, ...number[]]}
      style={{ position: 'absolute', left: 0, right: 0, top: 0, height }}
    />
  );
}

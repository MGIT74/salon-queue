const zlib = require('zlib');

/**
 * Code de carte cadeau à scanner : 16 CHIFFRES (77 + le code en nombre sur 12 chiffres + 2 chiffres de contrôle). Des chiffres et
 * pas les lettres du code : une douchette réglée pour un autre clavier (QWERTY) mélange les lettres, jamais une suite de chiffres
 * lue comme celle des produits. 16 chiffres : pas un produit (14 au plus) ni une carte de fidélité (20).
 */
const CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function toScan(code) {
  if (typeof code !== 'string' || code.length !== 8) return null;
  let n = 0;
  for (const c of code) { const i = CHARS.indexOf(c); if (i < 0) return null; n = n * 31 + i; }
  const body = '77' + String(n).padStart(12, '0');
  return body + String(97 - Number(body) % 97).padStart(2, '0');
}
/** 16 chiffres scannés -> le code de la carte, ou null (autre chose, ou lecture abîmée). */
function fromScan(txt) {
  const t = String(txt || '').replace(/\s/g, '');
  if (!/^77\d{14}$/.test(t)) return null;
  let n = Number(t.slice(2, 14)), code = '';
  for (let i = 0; i < 8; i++) { code = CHARS[n % 31] + code; n = Math.floor(n / 31); }
  return toScan(code) === t ? code : null;
}

/* ---------- Code-barres (Code 128, chiffres par paires) ---------- */
const C128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 ' +
  '212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 ' +
  '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 ' +
  '214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112').split(' ');
/** Barres en « 1 » et espaces en « 0 », sans les marges. */
function bars(digits) {
  const v = [105]; for (let i = 0; i < digits.length; i += 2) v.push(Number(digits.slice(i, i + 2)));
  v.push(v.reduce((a, x, i) => a + x * (i || 1), 0) % 103, 106);
  return v.map((x) => [...C128[x]].map((w, i) => (i % 2 ? '0' : '1').repeat(Number(w))).join('')).join('');
}

/* ---------- QR code : version 1 (21 x 21), correction H, 16 chiffres : tient exactement, aucun autre cas à gérer ---------- */
function qr(digits) {
  let bits = '0001' + (16).toString(2).padStart(10, '0');
  for (let i = 0; i < 16; i += 3) { const p = digits.slice(i, i + 3); bits += Number(p).toString(2).padStart([0, 4, 7, 10][p.length], '0'); }
  bits += '0000';                                                                     // 72 bits = 9 octets, la capacité exacte
  const data = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
  // Reed-Solomon, 17 octets de correction, corps GF(256) / 0x11D
  const exp = [], log = []; for (let i = 0, x = 1; i < 255; i++) { exp[i] = x; log[x] = i; x <<= 1; if (x > 255) x ^= 0x11D; }
  const mul = (a, b) => (a && b ? exp[(log[a] + log[b]) % 255] : 0);
  let gen = [1]; for (let i = 0; i < 17; i++) { const g = gen.concat(0); for (let j = 0; j < gen.length; j++) g[j + 1] ^= mul(gen[j], exp[i]); gen = g; }
  const rem = data.concat(new Array(17).fill(0)); for (let i = 0; i < 9; i++) { const f = rem[i]; for (let j = 0; j < gen.length; j++) rem[i + j] ^= mul(gen[j], f); }
  const stream = data.concat(rem.slice(9)).map((b) => b.toString(2).padStart(8, '0')).join('');

  const N = 21, base = Array.from({ length: N }, () => new Array(N).fill(null));
  const set = (r, c, v) => { if (r >= 0 && c >= 0 && r < N && c < N) base[r][c] = v ? 1 : 0; };
  for (const [r0, c0] of [[0, 0], [0, 14], [14, 0]]) for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) {
    const d = Math.max(Math.abs(r - 3), Math.abs(c - 3)); set(r0 + r, c0 + c, d === 3 || d <= 1);
  }
  for (let i = 8; i < 13; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  // Emplacements du format : bit 14 (le premier) à bit 0, deux copies
  const f1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const f2 = [[20, 8], [19, 8], [18, 8], [17, 8], [16, 8], [15, 8], [14, 8], [8, 13], [8, 14], [8, 15], [8, 16], [8, 17], [8, 18], [8, 19], [8, 20]];
  f1.concat(f2).forEach(([r, c]) => set(r, c, 0)); set(13, 8, 1);
  const cells = []; for (let c = N - 1, up = true; c > 0; c -= 2, up = !up) { if (c === 6) c--; for (let i = 0; i < N; i++) for (const cc of [c, c - 1]) { const r = up ? N - 1 - i : i; if (base[r][cc] === null) cells.push([r, cc]); } }
  const masks = [(r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2, (r, c) => (r * c) % 2 + (r * c) % 3, (r, c) => ((r * c) % 2 + (r * c) % 3) % 2, (r, c) => ((r + c) % 2 + (r * c) % 3) % 2];
  let best = null, low = Infinity;
  masks.forEach((m, k) => {
    const g = base.map((r) => r.slice()); cells.forEach(([r, c], i) => { g[r][c] = Number(stream[i]) ^ (m(r, c) === 0 ? 1 : 0); });
    const d = (2 << 3) | k; let e = d << 10; for (let i = 14; i >= 10; i--) if (e & (1 << i)) e ^= 0x537 << (i - 10);     // H = 10
    const fmt = ((d << 10) | e) ^ 0x5412; for (let i = 0; i < 15; i++) { const b = (fmt >> (14 - i)) & 1; g[f1[i][0]][f1[i][1]] = b; g[f2[i][0]][f2[i][1]] = b; }
    let score = 0; const lines = g.map((r) => r.join('')).concat(g[0].map((_, c) => g.map((r) => r[c]).join('')));
    lines.forEach((l) => { (l.match(/0{5,}|1{5,}/g) || []).forEach((x) => { score += x.length - 2; }); score += 40 * (l.split(/(?=10111010000|00001011101)/).length - 1); });
    for (let r = 0; r < N - 1; r++) for (let c = 0; c < N - 1; c++) if (g[r][c] === g[r][c + 1] && g[r][c] === g[r + 1][c] && g[r][c] === g[r + 1][c + 1]) score += 3;
    score += 10 * Math.floor(Math.abs(lines.slice(0, N).join('').replace(/0/g, '').length * 100 / (N * N) - 50) / 5);
    if (score < low) { low = score; best = g; }
  });
  return best.map((r) => r.join(''));
}
/** Le même en image PNG (emails : les messageries n'affichent pas les dessins SVG). */
function qrPng(digits, scale = 10, quiet = 4) {
  const rows = qr(digits), n = (rows.length + quiet * 2) * scale, line = (r) => {
    const b = Buffer.alloc(n + 1, 255); b[0] = 0;
    if (r) for (let c = 0; c < r.length; c++) if (r[c] === '1') b.fill(0, 1 + (c + quiet) * scale, 1 + (c + quiet + 1) * scale);
    return new Array(scale).fill(b);
  };
  const raw = Buffer.concat([].concat(...new Array(quiet).fill(0).map(() => line()), ...rows.map(line), ...new Array(quiet).fill(0).map(() => line())));
  const crcT = Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const chunk = (type, d) => { const t = Buffer.concat([Buffer.from(type), d]), o = Buffer.alloc(d.length + 12); o.writeUInt32BE(d.length, 0); t.copy(o, 4); let c = 0xFFFFFFFF; for (const x of t) c = crcT[(c ^ x) & 255] ^ (c >>> 8); o.writeUInt32BE((c ^ 0xFFFFFFFF) >>> 0, d.length + 8); return o; };
  const head = Buffer.alloc(13); head.writeUInt32BE(n, 0); head.writeUInt32BE(n, 4); head[8] = 8;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { toScan, fromScan, bars, qr, qrPng };

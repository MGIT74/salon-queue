'use strict';

// Fabrique un fichier .pkpass (Apple Wallet) sans bibliothèque : un zip contenant pass.json, les images,
// manifest.json (SHA-1 de chaque fichier) et signature (PKCS#7 détachée du manifeste, faite avec le certificat Apple).

const crypto = require('crypto');

/* ---------- DER (format des certificats et de la signature) ---------- */
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  let len;
  if (body.length < 128) len = Buffer.from([body.length]);
  else { let h = body.length.toString(16); if (h.length % 2) h = '0' + h; const b = Buffer.from(h, 'hex'); len = Buffer.concat([Buffer.from([0x80 | b.length]), b]); }
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
/** Lit l'élément placé à `at` : { all, body, end }. */
function read(buf, at) {
  let len = buf[at + 1], p = at + 2;
  if (len & 0x80) { const n = len & 0x7f; len = buf.readUIntBE(p, n); p += n; }
  return { all: buf.subarray(at, p + len), start: p, end: p + len };
}
/** Émetteur et numéro de série d'un certificat, octets d'origine. */
function issuerAndSerial(raw) {
  const tbs = read(raw, read(raw, 0).start);
  let at = tbs.start;
  if (raw[at] === 0xa0) at = read(raw, at).end;       // version
  const serial = read(raw, at), alg = read(raw, serial.end), issuer = read(raw, alg.end);
  return der(0x30, issuer.all, serial.all);
}
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const NULL = Buffer.from([0x05, 0x00]), ONE = Buffer.from([0x02, 0x01, 0x01]);
const OID = { data: '2a864886f70d010701', signedData: '2a864886f70d010702', contentType: '2a864886f70d010903', digest: '2a864886f70d010904', time: '2a864886f70d010905', sha256: '608648016503040201', rsa: '2a864886f70d010101' };

/** Signature PKCS#7 détachée. cert / chain : crypto.X509Certificate ; key : clé privée RSA. */
function signDetached(content, cert, chain, key, date) {
  const sha256 = der(0x30, oid(OID.sha256), NULL);
  const utc = (date || new Date()).toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
  const attrs = Buffer.concat([
    der(0x30, oid(OID.contentType), der(0x31, oid(OID.data))),
    der(0x30, oid(OID.time), der(0x31, der(0x17, Buffer.from(utc)))),
    der(0x30, oid(OID.digest), der(0x31, der(0x04, crypto.createHash('sha256').update(content).digest())))
  ].sort(Buffer.compare));
  const signature = crypto.sign('RSA-SHA256', der(0x31, attrs), key);
  const signer = der(0x30, ONE, issuerAndSerial(cert.raw), sha256, der(0xa0, attrs), der(0x30, oid(OID.rsa), NULL), der(0x04, signature));
  return der(0x30, oid(OID.signedData), der(0xa0, der(0x30, ONE, der(0x31, sha256), der(0x30, oid(OID.data)),
    der(0xa0, cert.raw, ...chain.map((c) => c.raw)), der(0x31, signer))));
}

/* ---------- Zip (fichiers non compressés) ---------- */
const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files) {
  const out = [], dir = [];
  let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name), common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x21, 8);          // version ; date fixe (1er janvier 1980)
    common.writeUInt32LE(crc32(data), 10); common.writeUInt32LE(data.length, 14); common.writeUInt32LE(data.length, 18); common.writeUInt16LE(n.length, 22);
    out.push(Buffer.from('504b0304', 'hex'), common, n, data);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(at, 10);
    dir.push(Buffer.from('504b01021400', 'hex'), common, tail, n);
    at += 30 + n.length + data.length;
  }
  const d = Buffer.concat(dir), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(d.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...out, d, end]);
}

function buildPkpass(pass, images, conf) {
  const files = Object.assign({ 'pass.json': Buffer.from(JSON.stringify(pass)) }, images);
  const manifest = {};
  Object.keys(files).forEach((k) => { manifest[k] = crypto.createHash('sha1').update(files[k]).digest('hex'); });
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest));
  files.signature = signDetached(files['manifest.json'], conf.cert, conf.chain, conf.key);
  return zip(files);
}

module.exports = { buildPkpass };

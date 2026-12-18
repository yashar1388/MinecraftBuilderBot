'use strict'
// Small big-endian NBT reader (Java Edition files). Returns plain JS values:
// compound -> object, list -> array, byte array -> Buffer (no copy),
// int array -> Int32Array, long array -> BigUint64Array,
// long -> BigInt. Unlike general NBT libraries it handles arrays of hundreds
// of millions of entries, which big schematics have.
const zlib = require('zlib')

function readNbt (buf) {
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = zlib.gunzipSync(buf, { maxOutputLength: 2 ** 31 - 1 })
    } catch (err) {
      throw new Error(`the file is gzip-compressed but couldn't be unpacked (${err.message}); it's probably damaged or only half downloaded`)
    }
  }
  let p = 0
  const need = n => { if (p + n > buf.length) throw new Error(`the data ends early at byte ${p} (the file is probably cut off or damaged)`) }
  const u8 = () => { need(1); return buf[p++] }
  const i16 = () => { need(2); const v = buf.readInt16BE(p); p += 2; return v }
  const u16 = () => { need(2); const v = buf.readUInt16BE(p); p += 2; return v }
  const i32 = () => { need(4); const v = buf.readInt32BE(p); p += 4; return v }
  const str = () => { const n = u16(); need(n); const s = buf.toString('utf8', p, p + n); p += n; return s }
  const len = () => { const n = i32(); if (n < 0) throw new Error(`negative array length at byte ${p}`); return n }

  function payload (type, depth) {
    if (depth > 512) throw new Error('NBT nested too deep')
    switch (type) {
      case 1: { need(1); const v = buf.readInt8(p); p += 1; return v }
      case 2: return i16()
      case 3: return i32()
      case 4: { need(8); const v = buf.readBigInt64BE(p); p += 8; return v }
      case 5: { need(4); const v = buf.readFloatBE(p); p += 4; return v }
      case 6: { need(8); const v = buf.readDoubleBE(p); p += 8; return v }
      case 7: { const n = len(); need(n); const v = buf.subarray(p, p + n); p += n; return v }
      case 8: return str()
      case 9: {
        const t = u8(); const n = len()
        const out = new Array(n)
        for (let i = 0; i < n; i++) out[i] = payload(t, depth + 1)
        return out
      }
      case 10: {
        const o = {}
        for (;;) {
          const t = u8()
          if (t === 0) return o
          o[str()] = payload(t, depth + 1)
        }
      }
      case 11: {
        const n = len(); need(n * 4)
        const out = new Int32Array(n)
        for (let i = 0; i < n; i++) out[i] = buf.readInt32BE(p + i * 4)
        p += n * 4
        return out
      }
      case 12: {
        const n = len(); need(n * 8)
        const out = new BigUint64Array(n) // 8 bytes each, not a BigInt object each
        for (let i = 0; i < n; i++) out[i] = buf.readBigUInt64BE(p + i * 8)
        p += n * 8
        return out
      }
      default: throw new Error(`unknown NBT tag type ${type} at byte ${p - 1} (this isn't an NBT file, or it's damaged)`)
    }
  }

  const rootType = u8()
  if (rootType !== 10) throw new Error(`it doesn't start like an NBT file (first byte ${rootType}); it may be a web page or a different format saved with the wrong extension`)
  const name = str()
  const value = payload(10, 0)
  return { name, value }
}

module.exports = { readNbt }

/**
 * msgpack-lite.js —— 零依赖标准 MessagePack 编解码器（100% 兼容 Dexter vla_protocol v106 / Python msgpack）
 *
 * 支持：nil / bool / int / uint / float32 / float64 / UTF-8 string / Uint8Array(bin) / Array / Map(Object)
 */

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeMsgpack(value) {
  const chunks = []

  function pushByte(b) {
    chunks.push(Uint8Array.of(b & 0xff))
  }

  function pushView(len, writer) {
    const buf = new ArrayBuffer(len)
    writer(new DataView(buf))
    chunks.push(new Uint8Array(buf))
  }

  function write(val) {
    if (val === null || val === undefined) {
      pushByte(0xc0)
      return
    }
    if (typeof val === 'boolean') {
      pushByte(val ? 0xc3 : 0xc2)
      return
    }
    if (typeof val === 'number') {
      if (Number.isInteger(val) && val >= -0x80000000 && val <= 0xffffffff) {
        if (val >= 0) {
          if (val <= 0x7f) {
            pushByte(val)
          } else if (val <= 0xff) {
            pushView(2, (v) => { v.setUint8(0, 0xcc); v.setUint8(1, val) })
          } else if (val <= 0xffff) {
            pushView(3, (v) => { v.setUint8(0, 0xcd); v.setUint16(1, val, false) })
          } else {
            pushView(5, (v) => { v.setUint8(0, 0xce); v.setUint32(1, val, false) })
          }
        } else if (val >= -32) {
          pushByte(val & 0xff)
        } else if (val >= -128) {
          pushView(2, (v) => { v.setUint8(0, 0xd0); v.setInt8(1, val) })
        } else if (val >= -32768) {
          pushView(3, (v) => { v.setUint8(0, 0xd1); v.setInt16(1, val, false) })
        } else {
          pushView(5, (v) => { v.setUint8(0, 0xd2); v.setInt32(1, val, false) })
        }
      } else {
        pushView(9, (v) => { v.setUint8(0, 0xcb); v.setFloat64(1, val, false) })
      }
      return
    }
    if (typeof val === 'string') {
      const bytes = textEncoder.encode(val)
      const n = bytes.byteLength
      if (n <= 31) {
        pushByte(0xa0 | n)
      } else if (n <= 0xff) {
        pushView(2, (v) => { v.setUint8(0, 0xd9); v.setUint8(1, n) })
      } else if (n <= 0xffff) {
        pushView(3, (v) => { v.setUint8(0, 0xda); v.setUint16(1, n, false) })
      } else {
        pushView(5, (v) => { v.setUint8(0, 0xdb); v.setUint32(1, n, false) })
      }
      chunks.push(bytes)
      return
    }
    if (val instanceof Uint8Array) {
      const n = val.byteLength
      if (n <= 0xff) {
        pushView(2, (v) => { v.setUint8(0, 0xc4); v.setUint8(1, n) })
      } else if (n <= 0xffff) {
        pushView(3, (v) => { v.setUint8(0, 0xc5); v.setUint16(1, n, false) })
      } else {
        pushView(5, (v) => { v.setUint8(0, 0xc6); v.setUint32(1, n, false) })
      }
      chunks.push(val)
      return
    }
    if (Array.isArray(val)) {
      const n = val.length
      if (n <= 15) {
        pushByte(0x90 | n)
      } else if (n <= 0xffff) {
        pushView(3, (v) => { v.setUint8(0, 0xdc); v.setUint16(1, n, false) })
      } else {
        pushView(5, (v) => { v.setUint8(0, 0xdd); v.setUint32(1, n, false) })
      }
      for (let i = 0; i < n; i++) write(val[i])
      return
    }
    if (typeof val === 'object') {
      const entries = Object.entries(val).filter(([, v]) => v !== undefined)
      const n = entries.length
      if (n <= 15) {
        pushByte(0x80 | n)
      } else if (n <= 0xffff) {
        pushView(3, (v) => { v.setUint8(0, 0xde); v.setUint16(1, n, false) })
      } else {
        pushView(5, (v) => { v.setUint8(0, 0xdf); v.setUint32(1, n, false) })
      }
      for (const [k, v] of entries) {
        write(k)
        write(v)
      }
      return
    }
    throw new TypeError(`Unsupported msgpack type: ${typeof val}`)
  }

  write(value)
  let total = 0
  for (const c of chunks) total += c.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

export function decodeMsgpack(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 0

  function readStr(len) {
    const slice = bytes.subarray(pos, pos + len)
    pos += len
    return textDecoder.decode(slice)
  }

  function readBin(len) {
    const out = bytes.slice(pos, pos + len)
    pos += len
    return out
  }

  function readArray(len) {
    const arr = new Array(len)
    for (let i = 0; i < len; i++) arr[i] = read()
    return arr
  }

  function readMap(len) {
    const obj = {}
    for (let i = 0; i < len; i++) {
      const k = read()
      obj[String(k)] = read()
    }
    return obj
  }

  function read() {
    if (pos >= bytes.byteLength) throw new RangeError('Unexpected end of msgpack input')
    const b = bytes[pos++]

    if (b <= 0x7f) return b
    if (b >= 0xe0) return b - 256
    if ((b & 0xe0) === 0xa0) return readStr(b & 0x1f)
    if ((b & 0xf0) === 0x90) return readArray(b & 0x0f)
    if ((b & 0xf0) === 0x80) return readMap(b & 0x0f)

    switch (b) {
      case 0xc0: return null
      case 0xc2: return false
      case 0xc3: return true
      case 0xc4: { const n = bytes[pos++]; return readBin(n) }
      case 0xc5: { const n = view.getUint16(pos, false); pos += 2; return readBin(n) }
      case 0xc6: { const n = view.getUint32(pos, false); pos += 4; return readBin(n) }
      case 0xca: { const v = view.getFloat32(pos, false); pos += 4; return v }
      case 0xcb: { const v = view.getFloat64(pos, false); pos += 8; return v }
      case 0xcc: return bytes[pos++]
      case 0xcd: { const v = view.getUint16(pos, false); pos += 2; return v }
      case 0xce: { const v = view.getUint32(pos, false); pos += 4; return v }
      case 0xcf: { const v = Number(view.getBigUint64(pos, false)); pos += 8; return v }
      case 0xd0: { const v = view.getInt8(pos); pos += 1; return v }
      case 0xd1: { const v = view.getInt16(pos, false); pos += 2; return v }
      case 0xd2: { const v = view.getInt32(pos, false); pos += 4; return v }
      case 0xd3: { const v = Number(view.getBigInt64(pos, false)); pos += 8; return v }
      case 0xd9: { const n = bytes[pos++]; return readStr(n) }
      case 0xda: { const n = view.getUint16(pos, false); pos += 2; return readStr(n) }
      case 0xdb: { const n = view.getUint32(pos, false); pos += 4; return readStr(n) }
      case 0xdc: { const n = view.getUint16(pos, false); pos += 2; return readArray(n) }
      case 0xdd: { const n = view.getUint32(pos, false); pos += 4; return readArray(n) }
      case 0xde: { const n = view.getUint16(pos, false); pos += 2; return readMap(n) }
      case 0xdf: { const n = view.getUint32(pos, false); pos += 4; return readMap(n) }
      default:
        throw new Error(`Unsupported msgpack byte 0x${b.toString(16)}`)
    }
  }

  return read()
}

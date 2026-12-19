/** Decodes a protobuf message with a schema from scripts/computer-use/apc-schema.mjs ({messages, enums},
 * fields keyed by number). Enum values come back as their names; bytes fields as their length.
 * Varints read as Numbers while they fit 53 bits (every tag, length, id and enum does) and as BigInt past that. */
const utf8 = new TextDecoder();
export function decode(schema, buf, typeName) {
  const isBuffer = Buffer.isBuffer(buf);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  const varint = () => {
    const first = buf[pos++];
    if (first < 0x80) return first;
    let result = first & 0x7f, scale = 128;
    for (let at = 1; at < 7; at++) {
      const byte = buf[pos++];
      result += (byte & 0x7f) * scale;
      if (byte < 0x80) return result;
      scale *= 128;
    }
    // Past 49 bits: the rest in BigInt, from the seven bytes already read.
    let big = BigInt(result), shift = 49n;
    for (;;) { const byte = buf[pos++]; big |= BigInt(byte & 0x7f) << shift; if (byte < 0x80) return big; shift += 7n; }
  };
  function scalar(type, wt) {
    if (wt === 0) {
      const v = varint();
      if (type === 'bool') return v != 0;
      if (typeof v === 'number') {
        if (type === 'sint32' || type === 'sint64') return v % 2 ? -(v + 1) / 2 : v / 2;
        if (schema.enums[type]) return schema.enums[type][v] ?? v;
        return v;
      }
      if (type === 'sint32' || type === 'sint64') return Number((v >> 1n) ^ -(v & 1n));
      if (type === 'int32' || type === 'int64') return Number(BigInt.asIntN(64, v));
      if (schema.enums[type]) return schema.enums[type][Number(v)] ?? Number(v);
      return Number(v);
    }
    if (wt === 5) { const at = pos; pos += 4; return type === 'float' ? dv.getFloat32(at, true) : dv.getInt32(at, true); }
    if (wt === 1) { const at = pos; pos += 8; return type === 'double' ? dv.getFloat64(at, true) : Number(dv.getBigInt64(at, true)); }
    throw Error(`wire type ${wt} for ${type}`);
  }
  const rootOut = {};
  const stack = [{pos: 0, end: buf.length, fields: schema.messages[typeName] ?? {}, out: rootOut}];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    pos = frame.pos;
    if (pos >= frame.end) {
      stack.pop();
      continue;
    }
    const {fields, out} = frame;
    const tag = Number(varint()), num = tag >>> 3, wt = tag & 7, def = fields[num];
    if (wt === 2) {
      const len = Number(varint()), start = pos, end = start + len;
      frame.pos = end;
      if (!def) continue;
      if (def.type === 'string') {
        const value = isBuffer ? buf.toString('utf8', start, end) : utf8.decode(buf.subarray(start, end));
        if (def.repeated) (out[def.name] ??= []).push(value); else out[def.name] = value;
      } else if (def.type === 'bytes') {
        if (def.repeated) (out[def.name] ??= []).push(len); else out[def.name] = len;
      } else if (schema.messages[def.type]) {
        const child = {};
        if (def.repeated) (out[def.name] ??= []).push(child); else out[def.name] = child;
        stack.push({pos: start, end, fields: schema.messages[def.type] ?? {}, out: child});
      } else { // packed repeated scalars or enums
        const target = (out[def.name] ??= []);
        const elemWt = def.type === 'float' || def.type === 'fixed32' || def.type === 'sfixed32' ? 5 : def.type === 'double' || def.type === 'fixed64' || def.type === 'sfixed64' ? 1 : 0;
        pos = start;
        while (pos < end) target.push(scalar(def.type, elemWt));
      }
      continue;
    }
    const value = scalar(def?.type ?? 'uint64', wt);
    frame.pos = pos;
    if (!def) continue;
    if (def.repeated) (out[def.name] ??= []).push(value); else out[def.name] = value;
  }
  return rootOut;
}

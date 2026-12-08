// Read selected fields from the native conversation protobufs without decoding unrelated content.
export function fields(bytes) {
  const result = new Map();
  if (!(bytes instanceof Uint8Array)) return result;
  let at = 0;
  const integer = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && at < bytes.length; shift += 7n) {
      const byte = bytes[at++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) {
        // Unselected signed protobuf fields (for example checkpoint_index=-1)
        // use ten-byte varints. Preserve them without treating them as counters.
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error('Incomplete CLI metric protobuf');
  };
  while (at < bytes.length) {
    const tag = integer();
    if (typeof tag !== 'number') throw new Error('Invalid CLI metric tag');
    const number = Math.floor(tag / 8), wire = tag & 7;
    if (!number) throw new Error('Invalid CLI metric field');
    let value;
    if (wire === 0) value = integer();
    else {
      const length = wire === 2 ? integer() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (typeof length !== 'number' || length < 0 || at + length > bytes.length) throw new Error('Invalid CLI metric wire value');
      value = bytes.subarray(at, at + length); at += length;
    }
    const values = result.get(number) ?? [];
    values.push(value); result.set(number, values);
  }
  return result;
}
export const first = (message, number) => message.get(number)?.[0];
export const child = (message, number) => fields(first(message, number));
export const counter = (message, number) => {
  const value = first(message, number) ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid CLI metric counter');
  return value;
};

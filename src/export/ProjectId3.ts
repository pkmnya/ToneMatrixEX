import { PROJECT_LIMITS } from '../core/ProjectLimits';
import { EXPORT_LIMITS } from './ExportLimits';

const DESCRIPTION = 'TONEMATRIX_STATE';
const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes);
function syncsafe(bytes: Uint8Array, offset: number): number | null {
  if (offset + 4 > bytes.length || bytes.subarray(offset, offset + 4).some(value => value >= 128)) return null;
  return bytes[offset] * 0x200000 + bytes[offset + 1] * 0x4000 + bytes[offset + 2] * 0x80 + bytes[offset + 3];
}

/** A bounded reader for leading ID3v2.3/2.4 project frames, not a general MP3 parser. */
export class ProjectId3 {
  static create(code: string): Uint8Array {
    if (code.length > PROJECT_LIMITS.maxCodeLength || !/^[\x20-\x7e]+$/.test(code)) throw new Error('Project code must be bounded ASCII');
    // Both TMX_v3 and its description are ASCII: encoding 0 is valid Latin-1 in v2.3.
    const payload = new TextEncoder().encode('\0' + DESCRIPTION + '\0' + code);
    const size = 10 + payload.length;
    const bytes = new Uint8Array(10 + size);
    bytes.set([0x49, 0x44, 0x33, 3, 0, 0, (size >>> 21) & 127, (size >>> 14) & 127, (size >>> 7) & 127, size & 127]);
    bytes.set([0x54, 0x58, 0x58, 0x58], 10);
    new DataView(bytes.buffer).setUint32(14, payload.length);
    bytes.set(payload, 20);
    return bytes;
  }

  static read(buffer: ArrayBuffer): string | null {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 10 || ascii(bytes.subarray(0, 3)) !== 'ID3') return null;
    const version = bytes[3], flags = bytes[5];
    if ((version !== 3 && version !== 4) || bytes[4] !== 0) return null;
    if ((flags & 0x80) || (flags & (version === 3 ? 0x1f : 0x0f))) return null;
    const size = syncsafe(bytes, 6);
    if (size === null) return null;
    const end = 10 + size, footer = version === 4 && !!(flags & 0x10);
    if (end + (footer ? 10 : 0) > Math.min(bytes.length, EXPORT_LIMITS.maxId3Bytes)) return null;
    if (footer) {
      if (ascii(bytes.subarray(end, end + 3)) !== '3DI') return null;
      for (let i = 3; i < 10; i++) if (bytes[end + i] !== bytes[i]) return null;
    }
    const view = new DataView(buffer);
    let offset = 10;
    if (flags & 0x40) {
      if (offset + 4 > end) return null;
      const extension = version === 3 ? view.getUint32(offset) + 4 : syncsafe(bytes, offset);
      if (extension === null || extension < (version === 3 ? 10 : 6) || offset + extension > end) return null;
      offset += extension;
    }
    let result: string | null = null;
    while (offset < end) {
      if (bytes[offset] === 0) {
        if (footer || bytes.subarray(offset, end).some(value => value !== 0)) return null;
        break;
      }
      if (offset + 10 > end) return null;
      const id = ascii(bytes.subarray(offset, offset + 4));
      if (!/^[A-Z0-9]{4}$/.test(id)) return null;
      const length = version === 3 ? view.getUint32(offset + 4) : syncsafe(bytes, offset + 4);
      if (length === null || length < 1 || offset + 10 + length > end) return null;
      const status = bytes[offset + 8], format = bytes[offset + 9];
      if ((status & (version === 3 ? 0x1f : 0x8f)) || (format & (version === 3 ? 0x1f : 0xb0))) return null;
      if (id === 'TXXX') {
        // Grouped/compressed/encrypted/unsynchronised project frames are unsupported.
        if (format) return null;
        const text = this._decode(bytes.subarray(offset + 10, offset + 10 + length), version);
        if (text === null) return null;
        const separator = text.indexOf('\0');
        if (separator < 0) return null;
        if (text.slice(0, separator) === DESCRIPTION) {
          if (result !== null) return null;
          const code = text.slice(separator + 1).replace(/^\ufeff/, '').replace(/\0+$/, '');
          if ((!code.startsWith('TMX_v3|') && !code.startsWith('TMX_v4|') && !code.startsWith('TMX_v5|')) || code.length > PROJECT_LIMITS.maxCodeLength || !/^[\x20-\x7e]+$/.test(code)) return null;
          result = code;
        }
      }
      offset += 10 + length;
    }
    return result;
  }

  private static _decode(payload: Uint8Array, version: number): string | null {
    const encoding = payload[0];
    let codec: string;
    if (encoding === 0) codec = 'iso-8859-1';
    else if (encoding === 3) codec = 'utf-8'; // accept older project v2.3/UTF-8 exports, too
    else if (encoding === 1) {
      if (payload[1] === 0xff && payload[2] === 0xfe) codec = 'utf-16le';
      else if (payload[1] === 0xfe && payload[2] === 0xff) codec = 'utf-16be';
      else return null;
    } else if (encoding === 2 && version === 4) codec = 'utf-16be';
    else return null;
    if ((encoding === 1 || encoding === 2) && (payload.length - 1) % 2 !== 0) return null;
    try { return new TextDecoder(codec, { fatal: true }).decode(payload.subarray(1)); }
    catch { return null; }
  }
}

/** File-byte decoding and conservative text/binary guards for the mobile viewer. */

export const FILE_VIEWER_MAX_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

export type DecodedTextFile =
  | { ok: true; text: string; encoding: 'utf-8' | 'utf-16le' | 'utf-16be' }
  | { ok: false; reason: 'binary' | 'invalid-utf8' };

export function decodeBase64Bytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned) return new Uint8Array();
  if (typeof atob !== 'function') {
    throw new Error('当前环境不支持 Base64 解码');
  }
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function hasUtf16Bom(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return null;
}

function looksLikeBinaryUtf8(bytes: Uint8Array): boolean {
  const length = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  if (length === 0) return false;
  let controlCount = 0;
  for (let index = 0; index < length; index += 1) {
    const byte = bytes[index]!;
    if (byte === 0) return true;
    const control = byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c;
    if (control) controlCount += 1;
  }
  return controlCount / length > 0.3;
}

/**
 * Decode bytes as text only when there is positive evidence it is safe.
 * UTF-16 BOMs are honored; otherwise the viewer contract is UTF-8. Files in
 * another legacy encoding fail honestly instead of rendering mojibake.
 */
/**
 * Drop a trailing UTF-8 sequence cut by a byte-range read. This is applied
 * only when the host says more bytes follow; a file that truly ends in an
 * incomplete sequence still fails as invalid UTF-8.
 */
export function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  let leadIndex = -1;
  const firstCandidate = Math.max(0, bytes.length - 4);
  for (let index = bytes.length - 1; index >= firstCandidate; index -= 1) {
    if ((bytes[index]! & 0xc0) !== 0x80) {
      leadIndex = index;
      break;
    }
  }
  if (leadIndex < 0) return bytes;
  const lead = bytes[leadIndex]!;
  const expected = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 0;
  if (expected <= 1) return bytes;
  return bytes.length - leadIndex < expected ? bytes.subarray(0, leadIndex) : bytes;
}

function trimIncompleteUtf16Tail(bytes: Uint8Array, encoding: 'utf-16le' | 'utf-16be'): Uint8Array {
  let end = bytes.length - (bytes.length % 2);
  if (end >= 2) {
    const high = bytes[end - 2]!;
    const low = bytes[end - 1]!;
    const unit = encoding === 'utf-16le' ? high | (low << 8) : (high << 8) | low;
    // A byte cap can split a surrogate pair. Do not render a replacement
    // character for the unpaired high surrogate when more bytes exist.
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 2;
  }
  return bytes.subarray(0, end);
}

export function decodeTextFileBytes(
  bytes: Uint8Array,
  options: { truncated?: boolean } = {},
): DecodedTextFile {
  const utf16 = hasUtf16Bom(bytes);
  if (utf16) {
    try {
      const body = bytes.subarray(2);
      const text = new TextDecoder(utf16).decode(options.truncated ? trimIncompleteUtf16Tail(body, utf16) : body);
      return { ok: true, text, encoding: utf16 };
    } catch {
      return { ok: false, reason: 'binary' };
    }
  }

  if (looksLikeBinaryUtf8(bytes)) {
    return { ok: false, reason: 'binary' };
  }
  try {
    const input = options.truncated ? trimIncompleteUtf8Tail(bytes) : bytes;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(input);
    return { ok: true, text: text.replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  } catch {
    return { ok: false, reason: 'invalid-utf8' };
  }
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

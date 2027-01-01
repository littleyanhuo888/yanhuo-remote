import { describe, expect, it } from 'vitest';
import { decodeBase64Bytes, decodeTextFileBytes, formatByteCount } from './content';

function bytes(values: number[]): Uint8Array {
  return new Uint8Array(values);
}

describe('file content guards', () => {
  it('decodes base64 bytes', () => {
    expect(Array.from(decodeBase64Bytes('aGVsbG8='))).toEqual([104, 101, 108, 108, 111]);
    expect(decodeBase64Bytes('')).toHaveLength(0);
  });

  it('decodes UTF-8 and strips a BOM', () => {
    const encoded = new TextEncoder().encode('\uFEFF你好\nemoji 🙂');
    const result = decodeTextFileBytes(encoded);
    expect(result).toMatchObject({ ok: true, encoding: 'utf-8' });
    expect(result.ok ? result.text : '').toBe('你好\nemoji 🙂');
  });

  it('decodes UTF-16 BOM files instead of calling them binary', () => {
    const littleEndian = bytes([0xff, 0xfe, 0x41, 0x00, 0x0a, 0x00, 0x42, 0x00]);
    const result = decodeTextFileBytes(littleEndian);
    expect(result).toMatchObject({ ok: true, encoding: 'utf-16le', text: 'A\nB' });
  });

  it('rejects NUL-containing binary data honestly', () => {
    const result = decodeTextFileBytes(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]));
    expect(result.ok).toBe(false);
    expect(!result.ok ? result.reason : '').toBe('binary');
  });

  it('rejects invalid UTF-8 rather than rendering mojibake', () => {
    const result = decodeTextFileBytes(bytes([0xe4, 0xbd, 0x20, 0x61]));
    expect(result.ok).toBe(false);
    expect(!result.ok ? result.reason : '').toBe('invalid-utf8');
  });

  it('drops only the incomplete final UTF-8 sequence for a truncated range read', () => {
    const encoded = new TextEncoder().encode('abc你');
    const truncated = encoded.subarray(0, encoded.length - 1);
    const result = decodeTextFileBytes(truncated, { truncated: true });
    expect(result).toMatchObject({ ok: true, encoding: 'utf-8' });
    expect(result.ok ? result.text : '').toBe('abc');

    const wholeFile = decodeTextFileBytes(truncated);
    expect(wholeFile.ok).toBe(false);
  });

  it('does not emit a replacement surrogate for a truncated UTF-16 range read', () => {
    // BOM + 🙂 in UTF-16LE, with the low surrogate's first byte cut off.
    const truncatedPair = bytes([0xff, 0xfe, 0x3d, 0xd8, 0x00]);
    const result = decodeTextFileBytes(truncatedPair, { truncated: true });
    expect(result).toMatchObject({ ok: true, encoding: 'utf-16le', text: '' });
  });

  it('formats byte counts for oversize notices', () => {
    expect(formatByteCount(512)).toBe('512 B');
    expect(formatByteCount(2048)).toBe('2.0 KiB');
    expect(formatByteCount(3 * 1024 * 1024)).toBe('3.00 MiB');
  });
});

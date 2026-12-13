import { describe, expect, it, vi } from 'vitest';
import {
  GIF_STATIC_FRAME_WARNING,
  IMAGE_INPUT_MAX_BYTES,
  ImageMediaError,
  base64FromDataUrl,
  base64ToBytes,
  buildQualityLadder,
  bytesToBase64,
  calculateFitDimensions,
  compressImageFile,
  createImageAttachmentId,
  dataUrlFromBase64,
  revokePreview,
  revokePreviews,
  toContentBlocks,
  validateImageFile,
} from './media';
import type { CompressImageOptions, DecodedImage, EncodeImageAttempt } from './media';

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GIF_HEADER = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

function makeFileWithHeader(header: number[], name: string, type: string, byteLength = 64): File {
  const bytes = new Uint8Array(Math.max(byteLength, header.length));
  bytes.set(header);
  return new File([bytes], name, { type });
}

function makePngFile(name = 'screen.png', type = 'image/png'): File {
  return makeFileWithHeader(PNG_HEADER, name, type);
}

function makeGifFile(): File {
  return makeFileWithHeader(GIF_HEADER, 'anim.gif', 'image/gif');
}

function makeDecode(width: number, height: number, cleanup?: () => void) {
  return vi.fn(async (_file: File): Promise<DecodedImage> => ({ width, height, source: { fake: true }, cleanup }));
}

function makeSizedBlob(size: number, type: string): Blob {
  return new Blob([new Uint8Array(size)], { type });
}

function injectedOptions(overrides: Partial<CompressImageOptions> = {}): CompressImageOptions {
  return {
    decodeImage: makeDecode(1200, 800),
    encodeImage: vi.fn(async (attempt: EncodeImageAttempt) => makeSizedBlob(128, attempt.mimeType)),
    createPreviewUrl: () => 'blob:preview',
    ...overrides,
  };
}

describe('validateImageFile', () => {
  it('接受真实 PNG 文件头并保留声明 MIME', async () => {
    const result = await validateImageFile(makePngFile());
    expect(result).toEqual({ ok: true, mimeType: 'image/png' });
  });

  it('接受 JPEG/WebP/GIF 魔数对应的声明 MIME', async () => {
    const cases: Array<{ header: number[]; mimeType: string; name: string }> = [
      { header: [0xff, 0xd8, 0xff, 0xe0], mimeType: 'image/jpeg', name: 'photo.jpg' },
      {
        header: [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
        mimeType: 'image/webp',
        name: 'photo.webp',
      },
      { header: GIF_HEADER, mimeType: 'image/gif', name: 'anim.gif' },
    ];
    for (const item of cases) {
      await expect(validateImageFile(makeFileWithHeader(item.header, item.name, item.mimeType))).resolves.toEqual({
        ok: true,
        mimeType: item.mimeType,
      });
    }
  });

  it('拒绝不支持的 MIME', async () => {
    const result = await validateImageFile(makeFileWithHeader([], 'x.heic', 'image/heic', 4));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(ImageMediaError);
      expect(result.error.code).toBe('unsupported_type');
      expect(result.error.message).toContain('JPEG');
    }
  });

  it('浏览器留空 type 时按真实文件头识别合法图片', async () => {
    const result = await validateImageFile(makePngFile('no-type.png', ''));
    expect(result).toEqual({ ok: true, mimeType: 'image/png' });
  });

  it('在读取内容前拒绝超过输入上限的文件', async () => {
    const file = new File([new Uint8Array(11)], 'large.png', { type: 'image/png' });
    const result = await validateImageFile(file, { maxInputBytes: 10 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('file_too_large');
      expect(result.error.message).toContain('上限');
    }
    expect(IMAGE_INPUT_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  it('拒绝声明 MIME 与文件头不一致的伪装输入', async () => {
    const result = await validateImageFile(makePngFile('fake.jpg', 'image/jpeg'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_image_data');
      expect(result.error.message).toContain('不一致');
    }
  });

  it('拒绝不是图片内容的输入', async () => {
    const bytes = new TextEncoder().encode('this is definitely not an image');
    const result = await validateImageFile(new File([bytes], 'text.png', { type: 'image/png' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_image_data');
    }
  });
});

describe('calculateFitDimensions / buildQualityLadder', () => {
  it('横向图片等比缩放到长边 1600px', () => {
    const result = calculateFitDimensions(2000, 1000, 1600);
    expect(result.width).toBe(1600);
    expect(result.height).toBe(800);
    expect(result.scale).toBeCloseTo(0.8);
  });

  it('纵向图片以高度为长边等比缩放', () => {
    const result = calculateFitDimensions(1000, 2000, 1600);
    expect(result.width).toBe(800);
    expect(result.height).toBe(1600);
    expect(result.scale).toBeCloseTo(0.8);
  });

  it('小图不放大且拒绝无效尺寸', () => {
    expect(calculateFitDimensions(320, 200, 1600)).toEqual({ width: 320, height: 200, scale: 1 });
    expect(() => calculateFitDimensions(0, 200, 1600)).toThrow(ImageMediaError);
  });

  it('质量序列从高到低且以最低质量收尾', () => {
    const ladder = buildQualityLadder();
    expect(ladder).toHaveLength(5);
    expect(ladder[0]).toBeCloseTo(0.86);
    expect(ladder[ladder.length - 1]).toBeCloseTo(0.45);
    for (let index = 1; index < ladder.length; index += 1) {
      expect(ladder[index]).toBeLessThan(ladder[index - 1]);
    }
    expect(buildQualityLadder(0.8, 0.7, 3)).toEqual([0.8, 0.75, 0.7]);
  });
});

describe('compressImageFile', () => {
  it('先缩放到长边 1600,并按质量迭代直到输出不超过 512KiB', async () => {
    const cleanup = vi.fn();
    const encodeCalls: EncodeImageAttempt[] = [];
    const encodeImage = vi.fn(async (attempt: EncodeImageAttempt) => {
      encodeCalls.push({ ...attempt });
      // 默认第一档 0.86 仍超限,第二档下降后成功,从而验证“自适应迭代”。
      return makeSizedBlob(attempt.quality >= 0.8 ? 520 * 1024 : 128 * 1024, attempt.mimeType);
    });
    const result = await compressImageFile(
      makePngFile(),
      injectedOptions({
        decodeImage: makeDecode(2000, 1000, cleanup),
        encodeImage,
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(encodeCalls).toHaveLength(2);
    expect(encodeCalls[0].width).toBe(1600);
    expect(encodeCalls[0].height).toBe(800);
    expect(encodeCalls[0].mimeType).toBe('image/webp');
    expect(encodeCalls[1].quality).toBeLessThan(encodeCalls[0].quality);
    expect(result.image.width).toBe(1600);
    expect(result.image.height).toBe(800);
    expect(result.image.size).toBe(128 * 1024);
    expect(result.image.mimeType).toBe('image/webp');
    expect(result.image.previewUrl).toBe('blob:preview');
    expect(result.image.base64.startsWith('data:')).toBe(false);
    expect(result.image.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(result.warnings).toEqual([]);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('输出二进制大小正好等于上限时仍接受(边界为闭区间)', async () => {
    const result = await compressImageFile(
      makePngFile(),
      injectedOptions({
        encodeImage: vi.fn(async (attempt: EncodeImageAttempt) => makeSizedBlob(1024, attempt.mimeType)),
        maxOutputBytes: 1024,
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.image.size).toBe(1024);
    }
  });

  it('检测到 WebP 被浏览器静默降级后改用 JPEG fallback', async () => {
    const requests: string[] = [];
    const qualities: number[] = [];
    const encodeImage = vi.fn(async (attempt: EncodeImageAttempt) => {
      requests.push(attempt.mimeType);
      qualities.push(attempt.quality);
      if (attempt.mimeType === 'image/webp') {
        // 旧浏览器常见行为:请求 WebP 却返回 PNG。管线应丢弃该探测结果并改试 JPEG。
        return makeSizedBlob(128, 'image/png');
      }
      return makeSizedBlob(128, 'image/jpeg');
    });
    const result = await compressImageFile(makePngFile(), injectedOptions({ encodeImage }));

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(requests).toEqual(['image/webp', 'image/jpeg']);
    expect(qualities[1]).toBeCloseTo(qualities[0]);
    expect(result.image.mimeType).toBe('image/jpeg');
  });

  it('最低质量仍超限时继续降低尺寸,到底后返回结构化中文 output_too_large', async () => {
    const cleanup = vi.fn();
    const encodeCalls: EncodeImageAttempt[] = [];
    const encodeImage = vi.fn(async (attempt: EncodeImageAttempt) => {
      encodeCalls.push({ ...attempt });
      return makeSizedBlob(1025, attempt.mimeType);
    });
    const result = await compressImageFile(
      makePngFile(),
      injectedOptions({
        decodeImage: makeDecode(200, 100, cleanup),
        encodeImage,
        maxOutputBytes: 1024,
        maxLongEdge: 100,
        minLongEdge: 80,
        initialQuality: 0.8,
        minQuality: 0.7,
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error).toBeInstanceOf(ImageMediaError);
    expect(result.error.code).toBe('output_too_large');
    expect(result.error.message).toContain('超过');
    expect(result.error.message).not.toContain('base64,');
    expect(encodeCalls[0].width).toBe(100);
    expect(encodeCalls.some((attempt) => attempt.width === 80)).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('解码失败返回结构化中文 decode_failed,而不是抛出未包装异常', async () => {
    const decodeImage = vi.fn(async (_file: File): Promise<DecodedImage> => {
      throw new Error('decoder exploded');
    });
    const result = await compressImageFile(makePngFile(), injectedOptions({ decodeImage }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error).toBeInstanceOf(ImageMediaError);
    expect(result.error.code).toBe('decode_failed');
    expect(result.error.message).toContain('解码失败');
    expect(result.error.message).not.toContain('decoder exploded');
  });

  it('GIF 被接受但明确返回静态化中文提醒', async () => {
    const result = await compressImageFile(makeGifFile(), injectedOptions());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.warnings).toEqual([GIF_STATIC_FRAME_WARNING]);
  });
});

describe('base64 / data URL 转换', () => {
  it('bytesToBase64 与 base64ToBytes 覆盖二进制边界并可往返', () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    expect(bytesToBase64(bytes)).toBe('AAEC/f7/');
    expect(Array.from(base64ToBytes('AAEC/f7/'))).toEqual([0, 1, 2, 253, 254, 255]);
    expect(bytesToBase64(base64ToBytes('YQ'))).toBe('YQ==');
  });

  it('base64 实现对 0/1/2 余数长度与浏览器 btoa/atob 语义一致', () => {
    for (let length = 0; length < 48; length += 1) {
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) {
        bytes[index] = (index * 73 + length * 19) & 0xff;
      }
      let binary = '';
      for (const byte of bytes) {
        binary += String.fromCharCode(byte);
      }
      const expected = length === 0 ? '' : window.btoa(binary);
      expect(bytesToBase64(bytes)).toBe(expected);
      expect(Array.from(base64ToBytes(expected))).toEqual(Array.from(bytes));
    }
  });

  it('base64FromDataUrl 去除前缀,dataUrlFromBase64 生成前缀', () => {
    expect(base64FromDataUrl('data:image/webp;base64,QUJD')).toBe('QUJD');
    expect(dataUrlFromBase64('image/webp', 'QUJD')).toBe('data:image/webp;base64,QUJD');
    expect(() => base64FromDataUrl('QUJD')).toThrow(ImageMediaError);
    expect(() => base64FromDataUrl('data:image/webp,QUJD')).toThrow(ImageMediaError);
  });
});

describe('createImageAttachmentId', () => {
  it('crypto.randomUUID 缺失时仍生成 UUID v4 形态 fallback', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { configurable: true, writable: true, value: undefined });
    try {
      const id = createImageAttachmentId();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, 'crypto', descriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'crypto');
      }
    }
  });
});

describe('toContentBlocks', () => {
  const imageInput = { mimeType: 'image/webp', base64: 'QUJD', name: '截图.png' };

  it('文本非空时文本块在前,图片块携带 mimeType/data/name', () => {
    expect(toContentBlocks('请看这张图', [imageInput])).toEqual([
      { type: 'text', text: '请看这张图' },
      { type: 'image', mimeType: 'image/webp', data: 'QUJD', name: '截图.png' },
    ]);
  });

  it('空文本 + 图片仍可组成可发送 content;空文本空图片返回空数组', () => {
    expect(toContentBlocks('', [imageInput])).toEqual([
      { type: 'image', mimeType: 'image/webp', data: 'QUJD', name: '截图.png' },
    ]);
    expect(toContentBlocks('', [])).toEqual([]);
  });

  it('拒绝含 data URL 前缀或缺 base64 的附件', () => {
    expect(() => toContentBlocks('', [{ ...imageInput, base64: 'data:image/webp;base64,QUJD' }])).toThrow(ImageMediaError);
    expect(() => toContentBlocks('', [{ ...imageInput, base64: '' }])).toThrow(ImageMediaError);
  });
});

describe('revokePreview / revokePreviews', () => {
  it('单个与批量释放均幂等,data: URL 不调用 revokeObjectURL', () => {
    if (typeof URL.revokeObjectURL !== 'function') {
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: () => undefined,
      });
    }
    const spy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const single = { previewUrl: 'blob:single' };
    revokePreview(single);
    revokePreview(single);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith('blob:single');

    const first = { previewUrl: 'blob:first' };
    const second = { previewUrl: 'blob:second' };
    revokePreviews([first, null, second, undefined]);
    revokePreviews([first, second]);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenCalledWith('blob:first');
    expect(spy).toHaveBeenCalledWith('blob:second');

    revokePreview({ previewUrl: 'data:image/webp;base64,QUJD' });
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

/**
 * 移动端图片附件压缩管线。
 *
 * 安全/资源约束:
 * - 输入先按声明 MIME + 文件头魔数双重校验,再交给浏览器解码;解码后的位图会被
 *   Canvas 重编码,因此输出不会携带原文件中的元数据或尾随内容。
 * - 压缩结果只在二进制大小不超过 512KiB 时返回成功;达到质量/尺寸保底仍超限
 *   时返回结构化中文错误,绝不静默回退到原图。
 * - createImageBitmap 优先显式使用 imageOrientation: 'from-image';失败时退回
 *   HTMLImageElement(现代浏览器默认同样按 EXIF 方向呈现)。个别旧浏览器忽略
 *   EXIF 时无法可靠区分是否已旋转,因此这里不手工二次旋转,避免双重旋转。
 * - GIF 可以被解码,但 Canvas 只能拿到当前/第一帧,输出一定是静态图;成功结果
 *   通过 warnings 给出中文说明。
 */

export const IMAGE_INPUT_MAX_BYTES = 20 * 1024 * 1024;
export const IMAGE_OUTPUT_MAX_BYTES = 512 * 1024;
export const IMAGE_OUTPUT_MAX_LONG_EDGE = 1600;
export const IMAGE_OUTPUT_MIN_LONG_EDGE = 320;
export const IMAGE_INITIAL_QUALITY = 0.86;
export const IMAGE_MIN_QUALITY = 0.45;
export const IMAGE_QUALITY_STEP_COUNT = 5;

export const GIF_STATIC_FRAME_WARNING = 'GIF 图片会转换为静态图片(只保留一帧)。';

export const SUPPORTED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

/** PNG 只作为浏览器既不支持 WebP 也不支持 JPEG 编码时的最后兜底;正常输出是 WebP/JPEG。 */
export const OUTPUT_IMAGE_MIME_TYPES = ['image/webp', 'image/jpeg', 'image/png'] as const;
export type ImageOutputMimeType = (typeof OUTPUT_IMAGE_MIME_TYPES)[number];

export interface ImageAttachment {
  id: string;
  name: string;
  /** 压缩后图像宽/高(像素),已按浏览器 EXIF 解码结果计算。 */
  width: number;
  height: number;
  /** 压缩后二进制字节数,不是 base64 字符数。 */
  size: number;
  /** 实际输出 MIME。优先 image/webp,浏览器不支持时 image/jpeg,极少数环境兜底 image/png。 */
  mimeType: ImageOutputMimeType;
  /** 裸 base64,不包含 data:image/...;base64, 前缀。 */
  base64: string;
  /** 通常是压缩 Blob 的 blob: URL;无 createObjectURL 的宿主会退化为 data: URL。 */
  previewUrl: string;
}

export type ImageMediaErrorCode =
  | 'invalid_file'
  | 'unsupported_type'
  | 'file_too_large'
  | 'invalid_image_data'
  | 'decode_failed'
  | 'canvas_unavailable'
  | 'encode_failed'
  | 'output_too_large';

/** composer 可直接把 message 展示给用户;detail 仅用于诊断,不含 base64/图片内容。 */
export class ImageMediaError extends Error {
  readonly code: ImageMediaErrorCode;
  readonly detail?: string;

  constructor(code: ImageMediaErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'ImageMediaError';
    this.code = code;
    this.detail = detail;
  }
}

export function isImageMediaError(error: unknown): error is ImageMediaError {
  return error instanceof ImageMediaError;
}

export type ImageValidationResult = { ok: true; mimeType: SupportedImageMimeType } | { ok: false; error: ImageMediaError };

export interface ValidateImageOptions {
  maxInputBytes?: number;
}

/**
 * 解码结果的 source 对管线核心是不透明句柄。默认浏览器实现放 ImageBitmap 或
 * HTMLImageElement;测试/嵌入宿主若注入 decodeImage,通常也要成对注入 encodeImage。
 */
export interface DecodedImage {
  width: number;
  height: number;
  source: unknown;
  cleanup?: () => void;
}

export type DecodeImageFn = (file: File) => Promise<DecodedImage>;

export interface EncodeImageAttempt {
  source: unknown;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  inputMimeType: SupportedImageMimeType;
  mimeType: ImageOutputMimeType;
  quality: number;
}

/** 返回缩放并编码后的 Blob;Blob.type 或文件头会用于识别浏览器真实输出格式。 */
export type EncodeImageFn = (attempt: EncodeImageAttempt) => Promise<Blob>;

export interface CompressImageOptions extends ValidateImageOptions {
  maxOutputBytes?: number;
  maxLongEdge?: number;
  minLongEdge?: number;
  initialQuality?: number;
  minQuality?: number;
  /** 默认 true:先请求 WebP;检测到浏览器实际降级时再切换到 JPEG/PNG。 */
  preferWebP?: boolean;
  decodeImage?: DecodeImageFn;
  encodeImage?: EncodeImageFn;
  createPreviewUrl?: (blob: Blob) => string;
}

export interface CompressImageSuccess {
  ok: true;
  image: ImageAttachment;
  /** 面向用户的非阻断提醒;GIF 静态化会出现在这里。 */
  warnings: string[];
}

export interface CompressImageFailure {
  ok: false;
  error: ImageMediaError;
}

export type CompressImageResult = CompressImageSuccess | CompressImageFailure;
export type ImageCompressionResult = CompressImageResult;

export interface ImageDimensions {
  width: number;
  height: number;
  scale: number;
}

/** 等比缩放到长边不超过 maxLongEdge;小图不放大。输出像素尺寸始终为正整数。 */
export function calculateFitDimensions(width: number, height: number, maxLongEdge = IMAGE_OUTPUT_MAX_LONG_EDGE): ImageDimensions {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new ImageMediaError('decode_failed', '图片尺寸无效,无法压缩。');
  }
  if (!Number.isFinite(maxLongEdge) || maxLongEdge < 1) {
    throw new ImageMediaError('encode_failed', '图片压缩尺寸配置无效。');
  }
  const longEdgeLimit = Math.max(1, Math.round(maxLongEdge));
  const sourceWidth = Math.max(1, Math.round(width));
  const sourceHeight = Math.max(1, Math.round(height));
  const longEdge = Math.max(sourceWidth, sourceHeight);
  if (longEdge <= longEdgeLimit) {
    return { width: sourceWidth, height: sourceHeight, scale: 1 };
  }
  if (sourceWidth >= sourceHeight) {
    const outputHeight = Math.max(1, Math.round((sourceHeight * longEdgeLimit) / sourceWidth));
    return { width: longEdgeLimit, height: outputHeight, scale: longEdgeLimit / sourceWidth };
  }
  const outputWidth = Math.max(1, Math.round((sourceWidth * longEdgeLimit) / sourceHeight));
  return { width: outputWidth, height: longEdgeLimit, scale: longEdgeLimit / sourceHeight };
}

/** 生成从高到低的质量迭代序列;端点会被钳到 0.05..1,且最后一项一定是 minQuality。 */
export function buildQualityLadder(
  initialQuality = IMAGE_INITIAL_QUALITY,
  minQuality = IMAGE_MIN_QUALITY,
  stepCount = IMAGE_QUALITY_STEP_COUNT,
): number[] {
  const high = clamp(initialQuality, 0.05, 1);
  const low = clamp(Math.min(minQuality, high), 0.05, high);
  const count = Math.max(1, Math.round(stepCount));
  if (count === 1 || Math.abs(high - low) < 0.0005) {
    return [roundQuality(low)];
  }
  const values: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const quality = high - ((high - low) * index) / (count - 1);
    const rounded = roundQuality(quality);
    if (values.length === 0 || values[values.length - 1] !== rounded) {
      values.push(rounded);
    }
  }
  if (values[values.length - 1] !== roundQuality(low)) {
    values.push(roundQuality(low));
  }
  return values;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const hasSecond = index + 1 < bytes.length;
    const hasThird = index + 2 < bytes.length;
    const second = hasSecond ? bytes[index + 1] : 0;
    const third = hasThird ? bytes[index + 2] : 0;
    output += alphabet[first >> 2];
    output += alphabet[((first & 0x03) << 4) | (second >> 4)];
    output += hasSecond ? alphabet[((second & 0x0f) << 2) | (third >> 6)] : '=';
    output += hasThird ? alphabet[third & 0x3f] : '=';
  }
  return output;
}

/** 宽松接受未补 padding 的 base64;非法字符/长度会抛 ImageMediaError。 */
export function base64ToBytes(base64: string): Uint8Array {
  let normalized = base64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new ImageMediaError('encode_failed', '图片 base64 编码格式不正确。');
  }
  const remainder = normalized.length % 4;
  if (remainder === 1) {
    throw new ImageMediaError('encode_failed', '图片 base64 编码长度不正确。');
  }
  if (remainder > 0) {
    normalized += '='.repeat(4 - remainder);
  }

  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  const outputLength = Math.max(0, (normalized.length / 4) * 3 - padding);
  const bytes = new Uint8Array(outputLength);
  let outputIndex = 0;
  for (let index = 0; index < normalized.length; index += 4) {
    const first = base64Value(normalized.charCodeAt(index));
    const second = base64Value(normalized.charCodeAt(index + 1));
    const thirdChar = normalized[index + 2];
    const fourthChar = normalized[index + 3];
    const third = thirdChar === '=' ? 0 : base64Value(normalized.charCodeAt(index + 2));
    const fourth = fourthChar === '=' ? 0 : base64Value(normalized.charCodeAt(index + 3));
    const triple = (first << 18) | (second << 12) | (third << 6) | fourth;
    if (outputIndex < outputLength) {
      bytes[outputIndex] = (triple >> 16) & 0xff;
      outputIndex += 1;
    }
    if (thirdChar !== '=' && outputIndex < outputLength) {
      bytes[outputIndex] = (triple >> 8) & 0xff;
      outputIndex += 1;
    }
    if (fourthChar !== '=' && outputIndex < outputLength) {
      bytes[outputIndex] = triple & 0xff;
      outputIndex += 1;
    }
  }
  return bytes;
}

/** 提取 data URL 的裸 base64;输入不是 base64 data URL 时抛结构化中文错误。 */
export function base64FromDataUrl(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(',');
  if (dataUrl.slice(0, 5).toLowerCase() !== 'data:' || commaIndex < 0) {
    throw new ImageMediaError('encode_failed', '图片编码结果不是有效的 data URL。');
  }
  const metadata = dataUrl.slice(5, commaIndex);
  const parts = metadata.split(';');
  if (!parts.some((part) => part.toLowerCase() === 'base64')) {
    throw new ImageMediaError('encode_failed', '图片编码结果不是 base64 data URL。');
  }
  const base64 = dataUrl.slice(commaIndex + 1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) {
    throw new ImageMediaError('encode_failed', '图片 base64 编码格式不正确。');
  }
  return base64;
}

export function dataUrlFromBase64(mimeType: string, base64: string): string {
  return `data:${mimeType};base64,${base64}`;
}

/** 识别常见静态图片魔数;用于拒绝“改 MIME/改扩展名”的伪装输入。 */
export function sniffImageMimeType(bytes: Uint8Array): SupportedImageMimeType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

/** 输入元数据 + 文件头校验;不解码像素,适合在选择文件后先做快速反馈。 */
export async function validateImageFile(file: File, options: ValidateImageOptions = {}): Promise<ImageValidationResult> {
  const maxInputBytes = positiveNumber(options.maxInputBytes, IMAGE_INPUT_MAX_BYTES);
  if (!isBlobLike(file)) {
    return {
      ok: false,
      error: new ImageMediaError('invalid_file', '没有选择有效的图片文件。'),
    };
  }
  if (!Number.isFinite(file.size) || file.size < 0) {
    return {
      ok: false,
      error: new ImageMediaError('invalid_file', '无法读取图片文件大小,请重新选择。'),
    };
  }
  if (file.size === 0) {
    return {
      ok: false,
      error: new ImageMediaError('invalid_image_data', '图片文件为空,请重新选择。'),
    };
  }
  if (file.size > maxInputBytes) {
    return {
      ok: false,
      error: new ImageMediaError(
        'file_too_large',
        `图片大小为 ${formatBinaryBytes(file.size)},超过 ${formatBinaryBytes(maxInputBytes)} 输入上限。`,
      ),
    };
  }

  const declaredMimeType = normalizeMimeType(file.type);
  const supportedDeclaredMimeType: SupportedImageMimeType | null = isSupportedImageMimeType(declaredMimeType) ? declaredMimeType : null;
  // 少数系统/浏览器会给合法图片留空 type。空 type 不代表伪装:仍会先读魔数,
  // 再要求浏览器真实解码并重编码;但显式声明成 HEIC 等不支持类型仍直接拒绝。
  if (declaredMimeType && !supportedDeclaredMimeType) {
    return {
      ok: false,
      error: new ImageMediaError('unsupported_type', '仅支持 JPEG、PNG、WebP 或 GIF 图片。HEIC 等格式请先在系统相册中导出为 JPEG/PNG。'),
    };
  }

  let header: Uint8Array;
  try {
    header = new Uint8Array(await readBlobBytes(file.slice(0, 16)));
  } catch (error) {
    return {
      ok: false,
      error: asImageMediaError(error, 'invalid_file', '无法读取图片文件头,请重新选择。'),
    };
  }
  const sniffedMimeType = sniffImageMimeType(header);
  if (!sniffedMimeType) {
    return {
      ok: false,
      error: new ImageMediaError('invalid_image_data', '文件内容不是可识别的 JPEG、PNG、WebP 或 GIF 图片。'),
    };
  }
  if (supportedDeclaredMimeType && sniffedMimeType !== supportedDeclaredMimeType) {
    return {
      ok: false,
      error: new ImageMediaError(
        'invalid_image_data',
        `文件内容看起来是 ${mimeTypeLabel(sniffedMimeType)},与声明的 ${mimeTypeLabel(supportedDeclaredMimeType)} 不一致;请重新导出后再试。`,
      ),
    };
  }
  return { ok: true, mimeType: sniffedMimeType };
}

/**
 * 压缩单个图片文件。预期输入错误全部以 {ok:false,error} 返回;error.message
 * 是可以直接展示的中文,error.code 可供 composer 做更细粒度分支。
 */
export async function compressImageFile(file: File, options: CompressImageOptions = {}): Promise<CompressImageResult> {
  let decoded: DecodedImage | null = null;
  let decodedCleanupDone = false;
  const cleanupDecoded = (): void => {
    if (decodedCleanupDone || !decoded?.cleanup) {
      return;
    }
    decodedCleanupDone = true;
    try {
      decoded.cleanup();
    } catch {
      // 清理失败不影响用户可见结果;浏览器最终会回收对象。
    }
  };
  try {
    const validation = await validateImageFile(file, options);
    if (!validation.ok) {
      return { ok: false, error: validation.error };
    }

    const decodeImage = options.decodeImage ?? decodeImageWithBrowser;
    try {
      decoded = await decodeImage(file);
    } catch (error) {
      throw asImageMediaError(error, 'decode_failed', '图片解码失败,文件可能已损坏或格式不受当前浏览器支持。');
    }
    validateDecodedImage(decoded);

    const encoded = await encodeAdaptively(decoded, validation.mimeType, options);
    // 原始位图在最后一次 Canvas 编码完成后即可释放;不要等到 base64/预览 URL
    // 生成完,否则高分辨率原图会多占用一段峰值内存。finally 仍兜底异常路径。
    cleanupDecoded();
    const outputBlob =
      normalizeMimeType(encoded.blob.type) === encoded.mimeType
        ? encoded.blob
        : new Blob([encoded.blob], { type: encoded.mimeType });
    let base64: string;
    try {
      base64 = bytesToBase64(new Uint8Array(await readBlobBytes(outputBlob)));
    } catch (error) {
      throw asImageMediaError(error, 'encode_failed', '无法读取压缩后的图片数据。');
    }

    const previewUrl = createPreviewUrlSafely(outputBlob, encoded.mimeType, base64, options);
    const image: ImageAttachment = {
      id: createImageAttachmentId(),
      name: typeof file.name === 'string' && file.name ? file.name : 'image',
      width: encoded.width,
      height: encoded.height,
      size: outputBlob.size,
      mimeType: encoded.mimeType,
      base64,
      previewUrl,
    };
    return {
      ok: true,
      image,
      warnings: validation.mimeType === 'image/gif' ? [GIF_STATIC_FRAME_WARNING] : [],
    };
  } catch (error) {
    return {
      ok: false,
      error: asImageMediaError(error, 'encode_failed', '图片处理失败,请重试。'),
    };
  } finally {
    cleanupDecoded();
  }
}

/** 抛出 ImageMediaError 的便捷包装;composer 更推荐使用不抛错的 compressImageFile。 */
export async function compressImageFileOrThrow(file: File, options: CompressImageOptions = {}): Promise<ImageAttachment> {
  const result = await compressImageFile(file, options);
  if (!result.ok) {
    throw result.error;
  }
  return result.image;
}

export interface TextContentBlock {
  type: 'text';
  text: string;
}

export interface ImageContentBlock {
  type: 'image';
  mimeType: string;
  data: string;
  name?: string;
}

/** 与 internal/drivers/acp/wire.go ContentBlock 的 text/image 子集逐字段兼容。 */
export type PromptContentBlock = TextContentBlock | ImageContentBlock;
/** 语义更贴近 hostd ACP wire 的别名;与 PromptContentBlock 完全同义。 */
export type AcpContentBlock = PromptContentBlock;

export interface PromptImageInput {
  mimeType: string;
  base64: string;
  name?: string;
}

/**
 * 组装 sessions.prompt 的 content 数组。text 只在长度非零时出现;这里保留原文,
 * 是否 trim 由 composer 决定。空文本 + 图片会返回纯图片块,hostd 已支持这种输入。
 */
export function toContentBlocks(text: string, images: readonly PromptImageInput[] = []): PromptContentBlock[] {
  const blocks: PromptContentBlock[] = [];
  if (text.length > 0) {
    blocks.push({ type: 'text', text });
  }
  for (const image of images) {
    if (!image || typeof image.mimeType !== 'string' || !image.mimeType || typeof image.base64 !== 'string' || !image.base64) {
      throw new ImageMediaError('invalid_file', '图片附件数据不完整,无法发送。');
    }
    if (image.base64.startsWith('data:')) {
      throw new ImageMediaError('invalid_file', '图片附件 base64 不应包含 data URL 前缀。');
    }
    const block: ImageContentBlock = {
      type: 'image',
      mimeType: image.mimeType,
      data: image.base64,
    };
    if (image.name) {
      block.name = image.name;
    }
    blocks.push(block);
  }
  return blocks;
}

/* WeakMap 记录同一附件对象最近一次已释放的 URL:重复调用不会重复 revoke,
 * 同一对象被复用为另一个新 URL 时仍能正确释放,且 WeakMap 本身不阻碍附件回收。 */
const revokedPreviewUrls = new WeakMap<object, string>();

/** 释放单个附件预览。重复调用安全且幂等;data: URL 无需释放会直接忽略。 */
export function revokePreview(image: Pick<ImageAttachment, 'previewUrl'> | null | undefined): void {
  if (!image || typeof image !== 'object') {
    return;
  }
  const previewUrl = image.previewUrl;
  if (!previewUrl || !previewUrl.startsWith('blob:')) {
    return;
  }
  if (revokedPreviewUrls.get(image) === previewUrl) {
    return;
  }
  revokedPreviewUrls.set(image, previewUrl);
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    return;
  }
  try {
    URL.revokeObjectURL(previewUrl);
  } catch {
    // revokeObjectURL 对失效 URL 本应是 no-op;个别宿主抛错也不影响附件移除。
  }
}

/** 批量释放附件预览;数组中的空洞/null/undefined 会被忽略。 */
export function revokePreviews(images: readonly (Pick<ImageAttachment, 'previewUrl'> | null | undefined)[] | null | undefined): void {
  if (!images) {
    return;
  }
  for (const image of images) {
    revokePreview(image);
  }
}

/** crypto.randomUUID 缺失时的 UUID v4 形态 fallback(仅作附件本地 id,不用于安全令牌)。 */
export function createImageAttachmentId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex
    .slice(8, 10)
    .join('')}-${hex.slice(10, 16).join('')}`;
}

/* ═══════════════════════════════════════════════════════════════════════
 * 以下为管线内部实现;导出钩子已在上方公开,核心质量/尺寸迭代保持可注入测试。
 * ═══════════════════════════════════════════════════════════════════════ */

interface EncodedCandidate {
  blob: Blob;
  mimeType: ImageOutputMimeType;
  width: number;
  height: number;
  quality: number;
  size: number;
}

async function encodeAdaptively(
  decoded: DecodedImage,
  inputMimeType: SupportedImageMimeType,
  options: CompressImageOptions,
): Promise<EncodedCandidate> {
  const encodeImage = options.encodeImage ?? encodeImageWithBrowser;
  const maxOutputBytes = positiveNumber(options.maxOutputBytes, IMAGE_OUTPUT_MAX_BYTES);
  const maxLongEdge = Math.max(1, Math.round(positiveNumber(options.maxLongEdge, IMAGE_OUTPUT_MAX_LONG_EDGE)));
  const configuredMinLongEdge = Math.max(1, Math.round(positiveNumber(options.minLongEdge, IMAGE_OUTPUT_MIN_LONG_EDGE)));
  const minLongEdge = Math.min(configuredMinLongEdge, maxLongEdge);
  const qualities = buildQualityLadder(options.initialQuality ?? IMAGE_INITIAL_QUALITY, options.minQuality ?? IMAGE_MIN_QUALITY);
  let dimensions = calculateFitDimensions(decoded.width, decoded.height, maxLongEdge);
  let activeMimeType: ImageOutputMimeType = options.preferWebP === false ? 'image/jpeg' : 'image/webp';
  if (activeMimeType === 'image/webp' && !options.encodeImage) {
    // 旧浏览器会用全尺寸 PNG 静默顶替 WebP;先用 1px Canvas 做廉价探测,
    // 能明确判定不支持时直接从 JPEG 开始。探测失败/结果含糊仍按 WebP 优先尝试。
    const webpSupport = detectWebPEncodeSupport();
    if (webpSupport === false) {
      activeMimeType = 'image/jpeg';
    }
  }
  let best: EncodedCandidate | null = null;

  for (;;) {
    let qualityIndex = 0;
    let pngQualityExhausted = false;
    while (qualityIndex < qualities.length && !pngQualityExhausted) {
      const quality = qualities[qualityIndex];
      const requestedMimeType = activeMimeType;
      let blob: Blob;
      try {
        blob = await encodeImage({
          source: decoded.source,
          sourceWidth: decoded.width,
          sourceHeight: decoded.height,
          width: dimensions.width,
          height: dimensions.height,
          inputMimeType,
          mimeType: requestedMimeType,
          quality,
        });
      } catch (error) {
        throw asImageMediaError(error, 'encode_failed', '图片压缩编码失败,当前浏览器可能不支持 Canvas 编码。');
      }
      if (!isBlobLike(blob) || blob.size <= 0) {
        throw new ImageMediaError('encode_failed', '浏览器没有生成有效的压缩图片。');
      }

      const actualMimeType = await detectOutputMimeType(blob);
      if (!actualMimeType) {
        throw new ImageMediaError('encode_failed', '无法识别浏览器生成的压缩图片格式。');
      }

      // WebP 优先策略:先真实请求 WebP。若浏览器静默降级成 PNG(旧 Safari
      // 常见行为),这张 PNG 只作为探测结果丢弃,同一质量立即改请求 JPEG;
      // 若已降级成 JPEG,则它本身就是要求的 JPEG fallback,可直接参与大小判断。
      if (requestedMimeType === 'image/webp' && actualMimeType !== 'image/webp') {
        activeMimeType = 'image/jpeg';
        if (actualMimeType === 'image/png') {
          continue;
        }
      }
      if (requestedMimeType === 'image/jpeg' && actualMimeType === 'image/png') {
        // 极少数宿主连 JPEG 编码也不支持。PNG 质量参数无标准语义,后面不再
        // 浪费质量迭代,只靠尺寸迭代逼近上限。
        activeMimeType = 'image/png';
      }

      const candidate: EncodedCandidate = {
        blob,
        mimeType: actualMimeType,
        width: dimensions.width,
        height: dimensions.height,
        quality,
        size: blob.size,
      };
      if (candidate.size <= maxOutputBytes) {
        return candidate;
      }
      if (!best || candidate.size < best.size) {
        best = candidate;
      }
      if (actualMimeType === 'image/png') {
        pngQualityExhausted = true;
        break;
      }
      qualityIndex += 1;
    }

    const nextDimensions = shrinkDimensions(dimensions, minLongEdge);
    if (!nextDimensions) {
      break;
    }
    dimensions = nextDimensions;
  }

  const limitText = formatBinaryBytes(maxOutputBytes);
  if (best) {
    throw new ImageMediaError(
      'output_too_large',
      `图片压缩到 ${best.width}×${best.height} 后最小仍有 ${formatBinaryBytes(
        best.size,
      )},超过 ${limitText} 上限。请换用细节较少的图片或先手动压缩。`,
    );
  }
  throw new ImageMediaError('output_too_large', `图片压缩后仍超过 ${limitText} 上限,请换用其他图片。`);
}

function shrinkDimensions(dimensions: ImageDimensions, minLongEdge: number): ImageDimensions | null {
  const longEdge = Math.max(dimensions.width, dimensions.height);
  if (longEdge <= minLongEdge) {
    return null;
  }
  let targetLongEdge = Math.max(minLongEdge, Math.floor(longEdge * 0.75));
  if (targetLongEdge >= longEdge) {
    targetLongEdge = longEdge - 1;
  }
  if (targetLongEdge < 1) {
    return null;
  }
  return calculateFitDimensions(dimensions.width, dimensions.height, targetLongEdge);
}

function validateDecodedImage(decoded: DecodedImage | null): asserts decoded is DecodedImage {
  if (!decoded || !Number.isFinite(decoded.width) || !Number.isFinite(decoded.height) || decoded.width <= 0 || decoded.height <= 0) {
    throw new ImageMediaError('decode_failed', '图片解码后的尺寸无效,无法压缩。');
  }
}

async function detectOutputMimeType(blob: Blob): Promise<ImageOutputMimeType | null> {
  try {
    const header = new Uint8Array(await readBlobBytes(blob.slice(0, 16)));
    const sniffed = sniffImageMimeType(header);
    if (sniffed === 'image/jpeg' || sniffed === 'image/png' || sniffed === 'image/webp') {
      return sniffed;
    }
  } catch {
    // 读文件头失败时仍可使用 Blob.type;下面统一判断。
  }
  const declared = normalizeMimeType(blob.type);
  return isOutputImageMimeType(declared) ? declared : null;
}

async function decodeImageWithBrowser(file: File): Promise<DecodedImage> {
  const createBitmap = typeof globalThis.createImageBitmap === 'function' ? globalThis.createImageBitmap.bind(globalThis) : null;
  if (createBitmap) {
    const attempts: (ImageBitmapOptions | undefined)[] = [
      {
        imageOrientation: 'from-image',
        colorSpaceConversion: 'default',
        premultiplyAlpha: 'default',
      },
      undefined,
    ];
    for (const bitmapOptions of attempts) {
      try {
        const bitmap = bitmapOptions ? await createBitmap(file, bitmapOptions) : await createBitmap(file);
        if (bitmap.width > 0 && bitmap.height > 0) {
          return {
            width: bitmap.width,
            height: bitmap.height,
            source: bitmap,
            cleanup: () => {
              try {
                bitmap.close();
              } catch {
                // close 对已关闭 bitmap 是安全的;异常不代表泄漏一定发生。
              }
            },
          };
        }
        try {
          bitmap.close();
        } catch {
          // 忽略无效 bitmap 清理异常,继续尝试 HTMLImageElement。
        }
      } catch {
        // createImageBitmap 在部分浏览器对 HEIC/GIF/EXIF 参数支持不同;继续尝试 <img>。
      }
    }
  }
  return decodeImageElementWithBrowser(file);
}

async function decodeImageElementWithBrowser(file: File): Promise<DecodedImage> {
  if (typeof Image === 'undefined') {
    throw new ImageMediaError('decode_failed', '当前浏览器不支持图片解码。');
  }

  let releaseInputUrl = (): void => undefined;
  let sourceUrl = '';
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      const objectUrl = URL.createObjectURL(file);
      sourceUrl = objectUrl;
      releaseInputUrl = () => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // 输入 URL 的重复释放是 no-op。
        }
      };
    } catch {
      sourceUrl = '';
    }
  }
  if (!sourceUrl) {
    if (typeof FileReader === 'undefined') {
      throw new ImageMediaError('decode_failed', '当前浏览器无法读取图片进行解码。');
    }
    sourceUrl = await readBlobAsDataUrl(file);
  }

  return new Promise<DecodedImage>((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    try {
      image.style.imageOrientation = 'from-image';
    } catch {
      // 旧浏览器没有该 CSS 属性;HTMLImageElement 默认行为仍是最佳努力。
    }

    let settled = false;
    image.onload = () => {
      if (settled) {
        return;
      }
      settled = true;
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      if (width <= 0 || height <= 0) {
        releaseInputUrl();
        reject(new ImageMediaError('decode_failed', '图片解码后的尺寸无效,无法压缩。'));
        return;
      }
      resolve({
        width,
        height,
        source: image,
        cleanup: () => {
          image.onload = null;
          image.onerror = null;
          releaseInputUrl();
        },
      });
    };
    image.onerror = () => {
      if (settled) {
        return;
      }
      settled = true;
      releaseInputUrl();
      reject(new ImageMediaError('decode_failed', '图片解码失败,文件可能已损坏或格式不受当前浏览器支持。'));
    };
    try {
      image.src = sourceUrl;
    } catch (error) {
      if (!settled) {
        settled = true;
        releaseInputUrl();
        reject(asImageMediaError(error, 'decode_failed', '图片解码失败,文件可能已损坏或格式不受当前浏览器支持。'));
      }
    }
  });
}

function detectWebPEncodeSupport(): boolean | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    if (typeof canvas.toDataURL !== 'function') {
      return null;
    }
    const dataUrl = canvas.toDataURL('image/webp').toLowerCase();
    if (dataUrl.startsWith('data:image/webp')) {
      return true;
    }
    if (dataUrl.startsWith('data:image/png') || dataUrl.startsWith('data:image/jpeg')) {
      return false;
    }
  } catch {
    // 结果不可信时返回 null,让真实编码路径按 WebP 优先自行识别。
  }
  return null;
}

async function encodeImageWithBrowser(attempt: EncodeImageAttempt): Promise<Blob> {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new ImageMediaError('canvas_unavailable', '当前浏览器不支持图片压缩所需的 Canvas。');
  }
  const canvas = document.createElement('canvas');
  canvas.width = attempt.width;
  canvas.height = attempt.height;
  let context: CanvasRenderingContext2D | null = null;
  try {
    context = canvas.getContext('2d');
  } catch (error) {
    throw asImageMediaError(error, 'canvas_unavailable', '当前浏览器不支持图片压缩所需的 Canvas 2D 上下文。');
  }
  if (!context) {
    throw new ImageMediaError('canvas_unavailable', '当前浏览器不支持图片压缩所需的 Canvas 2D 上下文。');
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  if (attempt.mimeType === 'image/jpeg') {
    // JPEG 没有 alpha;显式铺白底,避免透明 PNG/WebP 转 JPEG 后变黑。
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, attempt.width, attempt.height);
  }
  try {
    context.drawImage(attempt.source as CanvasImageSource, 0, 0, attempt.width, attempt.height);
  } catch (error) {
    throw asImageMediaError(error, 'encode_failed', '图片绘制到压缩画布失败。');
  }
  return encodeCanvasToBlob(canvas, attempt.mimeType, attempt.quality);
}

function encodeCanvasToBlob(canvas: HTMLCanvasElement, mimeType: ImageOutputMimeType, quality: number): Promise<Blob> {
  if (typeof canvas.toBlob === 'function') {
    return new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob((blob) => {
          if (blob && blob.size > 0) {
            resolve(blob);
          } else {
            reject(new ImageMediaError('encode_failed', '浏览器没有生成有效的压缩图片。'));
          }
        }, mimeType, quality);
      } catch (error) {
        reject(asImageMediaError(error, 'encode_failed', '浏览器 Canvas 图片编码失败。'));
      }
    });
  }
  if (typeof canvas.toDataURL === 'function') {
    try {
      const dataUrl = canvas.toDataURL(mimeType, quality);
      const base64 = base64FromDataUrl(dataUrl);
      const bytes = base64ToBytes(base64);
      const commaIndex = dataUrl.indexOf(',');
      const metadata = commaIndex > 5 ? dataUrl.slice(5, commaIndex) : '';
      const actualMimeType = metadata.split(';')[0] || mimeType;
      // base64ToBytes 内部新建的 Uint8Array 没有 offset,buffer 长度正好等于字节长度;
      // cast 只是为了兼容 TS 5.8 的 ArrayBufferLike/SharedArrayBuffer 泛型分化。
      return Promise.resolve(new Blob([bytes.buffer as ArrayBuffer], { type: actualMimeType }));
    } catch (error) {
      return Promise.reject(asImageMediaError(error, 'encode_failed', '浏览器 Canvas 图片编码失败。'));
    }
  }
  return Promise.reject(new ImageMediaError('canvas_unavailable', '当前浏览器不支持 Canvas 图片导出。'));
}

function createPreviewUrlSafely(blob: Blob, mimeType: ImageOutputMimeType, base64: string, options: CompressImageOptions): string {
  if (options.createPreviewUrl) {
    try {
      const customUrl = options.createPreviewUrl(blob);
      if (customUrl) {
        return customUrl;
      }
    } catch {
      // 预览 URL 生成失败不应丢弃已经成功的压缩结果,继续走浏览器默认路径。
    }
  }
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      return URL.createObjectURL(blob);
    } catch {
      // 继续退化到 data URL。
    }
  }
  return dataUrlFromBase64(mimeType, base64);
}

function readBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (blob && typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  if (typeof FileReader === 'undefined') {
    return Promise.reject(new ImageMediaError('invalid_file', '当前浏览器无法读取文件内容。'));
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new ImageMediaError('invalid_file', '文件读取结果格式不正确。'));
      }
    };
    reader.onerror = () => reject(new ImageMediaError('invalid_file', '文件读取失败,请重试。'));
    reader.readAsArrayBuffer(blob);
  });
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new ImageMediaError('invalid_file', '文件读取结果格式不正确。'));
      }
    };
    reader.onerror = () => reject(new ImageMediaError('invalid_file', '文件读取失败,请重试。'));
    reader.readAsDataURL(blob);
  });
}

function asImageMediaError(error: unknown, code: ImageMediaErrorCode, message: string): ImageMediaError {
  if (error instanceof ImageMediaError) {
    return error;
  }
  const detail = error instanceof Error && error.message ? error.message : undefined;
  return new ImageMediaError(code, message, detail);
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) {
    return minimum;
  }
  return Math.min(maximum, Math.max(minimum, value));
}

function roundQuality(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeMimeType(value: string | undefined | null): string {
  return (value ?? '').split(';', 1)[0].trim().toLowerCase();
}

function isSupportedImageMimeType(value: string): value is SupportedImageMimeType {
  return (SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

function isOutputImageMimeType(value: string): value is ImageOutputMimeType {
  return (OUTPUT_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

function isBlobLike(value: unknown): value is Blob {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as Blob).size === 'number' &&
    typeof (value as Blob).type === 'string' &&
    typeof (value as Blob).slice === 'function'
  );
}

function mimeTypeLabel(mimeType: SupportedImageMimeType): string {
  switch (mimeType) {
    case 'image/jpeg':
      return 'JPEG';
    case 'image/png':
      return 'PNG';
    case 'image/webp':
      return 'WebP';
    case 'image/gif':
      return 'GIF';
  }
}

function formatBinaryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes >= 1024 * 1024) {
    const value = bytes / (1024 * 1024);
    return `${trimTrailingZeros(value, value >= 10 ? 1 : 2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${trimTrailingZeros(bytes / 1024, 1)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

function trimTrailingZeros(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

function base64Value(code: number): number {
  if (code >= 65 && code <= 90) {
    return code - 65;
  }
  if (code >= 97 && code <= 122) {
    return code - 97 + 26;
  }
  if (code >= 48 && code <= 57) {
    return code - 48 + 52;
  }
  if (code === 43) {
    return 62;
  }
  if (code === 47) {
    return 63;
  }
  return 0;
}

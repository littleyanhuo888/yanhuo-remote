#!/usr/bin/env node
/**
 * 生成最终 dist/sw.js：
 * - 对 dist 中除 sw.js 与 sourcemap 外的全部文件做确定性 SHA-256；
 * - 额外把 public/sw.js 模板原文纳入 hash，避免 SW 逻辑变化不触发版本变化；
 * - 注入构建 hash 与 /assets/ precache 清单；
 * - 只写 <distDir>/sw.js，且通过同目录临时文件 + rename 原子替换。
 *
 * 用法：node scripts/gen-sw-version.mjs <distDir>
 * 退出码：0 成功；1 运行/校验失败；2 参数错误。
 */
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HASH_PLACEHOLDER = '__YH_SW_BUILD_HASH__';
const ASSETS_PLACEHOLDER = '__YH_SW_PRECACHE_ASSETS__';
const HASH_HEX_LENGTH = 16;
const GENERATED_SW_NAME = 'sw.js';
const HASH_ALGORITHM = 'sha256';
const HASH_DOMAIN = 'yanhuo-remote-v2/sw-build/v1';

function usage() {
  return 'Usage: node scripts/gen-sw-version.mjs <distDir>';
}

function normalizeRelativePath(value) {
  return value.split(path.sep).join('/');
}

function compareStable(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isExcludedFromHash(relativePath) {
  return (
    relativePath === GENERATED_SW_NAME ||
    relativePath.toLowerCase().endsWith('.map') ||
    relativePath.startsWith(`.${GENERATED_SW_NAME}.tmp-`)
  );
}

function assertExistingDirectory(directory, label) {
  if (!existsSync(directory)) {
    throw new Error(`${label} 不存在: ${directory}`);
  }
  if (!statSync(directory).isDirectory()) {
    throw new Error(`${label} 不是目录: ${directory}`);
  }
}

function assertRegularFile(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`${label} 不存在: ${filePath}`);
  }
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} 是符号链接，为避免写出 dist 外文件而拒绝处理: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} 不是普通文件: ${filePath}`);
  }
}

function sameFilesystemPath(left, right) {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (process.platform === 'win32') {
    return resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
  }
  return resolvedLeft === resolvedRight;
}

function collectDistFiles(distDir) {
  const files = [];

  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = normalizeRelativePath(path.relative(distDir, absolutePath));

      if (entry.isDirectory()) {
        walk(absolutePath);
        continue;
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`dist 中存在符号链接，已拒绝 hash: ${relativePath}`);
      }
      if (!entry.isFile() || isExcludedFromHash(relativePath)) {
        continue;
      }
      files.push({ absolutePath, relativePath });
    }
  }

  walk(distDir);
  files.sort((left, right) => compareStable(left.relativePath, right.relativePath));
  return files;
}

function addHashEntry(hash, label, contents) {
  hash.update(Buffer.from(`${label}\0${contents.length}\0`, 'utf8'));
  hash.update(contents);
}

function computeBuildHash(files, templateText) {
  const hash = createHash(HASH_ALGORITHM);
  hash.update(Buffer.from(`${HASH_DOMAIN}\0`, 'utf8'));
  addHashEntry(hash, 'template:public/sw.js', Buffer.from(templateText, 'utf8'));

  for (const file of files) {
    addHashEntry(hash, `file:${file.relativePath}`, readFileSync(file.absolutePath));
  }

  return hash.digest('hex').slice(0, HASH_HEX_LENGTH);
}

function toUrlPath(relativePath) {
  return `/${relativePath.split('/').map(encodeURIComponent).join('/')}`;
}

function immutableAssetUrls(files) {
  return files
    .filter((file) => file.relativePath.startsWith('assets/'))
    .map((file) => toUrlPath(file.relativePath));
}

function countOccurrences(text, needle) {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function replaceExactlyOnce(text, placeholder, replacement, label) {
  const occurrences = countOccurrences(text, placeholder);
  if (occurrences !== 1) {
    throw new Error(`${label} 占位符出现次数必须为 1，实际为 ${occurrences}`);
  }
  return text.replace(placeholder, replacement);
}

function writeFileAtomically(targetPath, text) {
  const temporaryPath = path.join(
    path.dirname(targetPath),
    `.${GENERATED_SW_NAME}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );

  try {
    writeFileSync(temporaryPath, text, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporaryPath, targetPath);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // 清理失败不遮蔽原始写入错误。
    }
    throw error;
  }
}

function formatError(error) {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

function main(argv) {
  if (argv.length === 3 && (argv[2] === '--help' || argv[2] === '-h')) {
    console.log(usage());
    return 0;
  }
  if (argv.length !== 3) {
    console.error(usage());
    return 2;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = path.resolve(scriptDir, '..');
  const templatePath = path.resolve(webRoot, 'public', GENERATED_SW_NAME);
  const distDir = path.resolve(process.cwd(), argv[2]);
  const targetSwPath = path.resolve(distDir, GENERATED_SW_NAME);
  const indexPath = path.resolve(distDir, 'index.html');

  assertExistingDirectory(distDir, 'distDir');
  assertRegularFile(indexPath, 'dist/index.html');
  assertRegularFile(targetSwPath, 'dist/sw.js');
  assertRegularFile(templatePath, 'public/sw.js 模板');

  if (sameFilesystemPath(targetSwPath, templatePath)) {
    throw new Error('dist/sw.js 与 public/sw.js 模板路径相同，拒绝覆盖源文件');
  }

  const templateText = readFileSync(templatePath, 'utf8');
  const files = collectDistFiles(distDir);
  const buildHash = computeBuildHash(files, templateText);
  const assetUrls = immutableAssetUrls(files);

  let output = replaceExactlyOnce(templateText, HASH_PLACEHOLDER, buildHash, 'build hash');
  output = replaceExactlyOnce(output, ASSETS_PLACEHOLDER, JSON.stringify(assetUrls), 'precache assets');

  if (output.includes(HASH_PLACEHOLDER) || output.includes(ASSETS_PLACEHOLDER)) {
    throw new Error('生成结果仍包含未替换占位符');
  }

  writeFileAtomically(targetSwPath, output);
  console.log(
    `[gen-sw-version] sw hash=${buildHash}; hashedFiles=${files.length}; precacheAssets=${assetUrls.length}`,
  );
  return 0;
}

try {
  process.exitCode = main(process.argv);
} catch (error) {
  console.error(`[gen-sw-version] ERROR: ${formatError(error)}`);
  process.exitCode = 1;
}

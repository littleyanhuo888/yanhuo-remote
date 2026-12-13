import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import './markdown.css';

/**
 * markdown 渲染引擎 v2(纯 React 节点树,零依赖)。
 *
 * 安全模型与 v1 相同:React 文本节点天然 HTML 转义,全程不出现
 * innerHTML / dangerouslySetInnerHTML;链接仅放行 http/https/mailto
 * 与相对链接,javascript: 等一律按原始文本降级。
 *
 * v2 在 v1(粗体/行内码/围栏代码块+复制/列表/链接/H1-H2)之上补齐:
 *  - GFM 表格(外层横向滚动容器,`\|` 转义,列对齐)
 *  - 引用块(可嵌套,深度上限 3,内部递归块级解析)
 *  - 斜体 *x* 与 _x_(下划线做词内保护,snake_case / __init__ 不误判)
 *  - 删除线 ~~x~~、H3/H4、水平线
 *  - 围栏支持 ``` 与 ~~~,闭合围栏长度感知;未闭合围栏安全渲染到结尾
 *  - 代码块:语言角标 + 零依赖词法着色(TS/JS/Go/Python/Bash/JSON/Diff)
 *    + 超 30 行默认折叠(+N 行已折叠胶囊) + 复制成功绿勾反馈
 *  - 行内/围栏内容长度全部设有上界,杜绝二次方扫描;深度嵌套有递归上限。
 */

/* ═══════════════ 行级判定(非全局正则,可安全共享) ═══════════════ */

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})[ \t]*(.*)$/;
const UL_ITEM_RE = /^\s*[-•]\s+(.*)$/;
const OL_ITEM_RE = /^\s*\d+\.\s+(.*)$/;
const HEADING_RE = /^\s*(#{1,4})\s+(.*?)\s*$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>[ \t]?(.*)$/;
const TABLE_DELIM_CELL_RE = /^:?-+:?$/;
const LANG_ID_RE = /^[A-Za-z0-9+#_.-]{1,24}$/;

/** 行内格式内容长度上界:防止无闭合标记时逐位置扫描到行尾造成二次方开销。 */
const INLINE_BOLD_MAX = 2000;
const INLINE_STRIKE_MAX = 2000;
const INLINE_EM_MAX = 500;
const INLINE_CODE_MAX = 2000;
const INLINE_LINKTEXT_MAX = 500;
const INLINE_LINKURL_MAX = 2048;
/** 行内嵌套递归上限(粗体套斜体套链接等),超出按原文本输出。 */
const INLINE_DEPTH_MAX = 4;
/** 引用块嵌套递归上限。 */
const QUOTE_DEPTH_MAX = 3;
/** 超过该行的代码块默认折叠。 */
const CODE_COLLAPSE_LINES = 30;
/** 超长代码跳过词法着色(仍保留角标/折叠/复制),防止移动端 CPU 抖动。 */
const HIGHLIGHT_MAX_CHARS = 100_000;

/** 复制成功后图标回落时间(补丁 01:600-800ms,取下限) */
const COPY_RESET_MS = 600;

/* ═══════════════ 行内码保护(v1 机制,不变) ═══════════════ */

/** 行内码占位符:把 `code` 摘出为 \u0000N\u0000,防止其内容被粗体/链接规则误解析。 */
function protectInlineCodes(src: string, codes: string[]): string {
  const re = new RegExp('`([^`]{1,' + INLINE_CODE_MAX + '})`', 'g');
  return src.replace(re, (_match: string, code: string): string => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
}

/** 回填被保护的行内码为 <code> 元素;无占位符时原样返回纯文本。 */
function restoreInlineCodes(text: string, codes: string[], keyBase: string): ReactNode[] {
  if (!text.includes('\u0000')) {
    return [text];
  }
  const nodes: ReactNode[] = [];
  const placeholderRe = /\u0000(\d+)\u0000/g;
  let cursor = 0;
  let seq = 0;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    nodes.push(
      <code key={`${keyBase}${seq++}`} className="chat-md-ic">
        {codes[Number(match[1])] ?? ''}
      </code>,
    );
    cursor = placeholderRe.lastIndex;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

/* ═══════════════ 行内解析 v2 ═══════════════ */

/**
 * 组合行内正则(每次调用新建实例,避免 g 标志 lastIndex 在递归中互相污染)。
 * 交替顺序即优先级:**粗体** → ~~删除线~~ → *斜体* → _斜体_ → [文字](链接)。
 * 内容长度上界见 INLINE_*_MAX;无闭合标记时regex扫描代价由此封顶为线性。
 */
const INLINE_TOKEN_SRC =
  '\\*\\*([\\s\\S]{1,' + INLINE_BOLD_MAX + '}?)\\*\\*' +
  '|~~([\\s\\S]{1,' + INLINE_STRIKE_MAX + '}?)~~' +
  '|\\*([^*]{1,' + INLINE_EM_MAX + '}?)\\*' +
  '|_([^_]{1,' + INLINE_EM_MAX + '}?)_' +
  '|\\[([^\\]]{1,' + INLINE_LINKTEXT_MAX + '})\\]\\(([^\\s)]{1,' + INLINE_LINKURL_MAX + '})\\)';

/** 下划线斜体的词内保护:`_` 两侧若是字母/数字/下划线则整段按原文输出。 */
function isWordChar(ch: string): boolean {
  return ch !== '' && /[A-Za-z0-9_]/.test(ch);
}

/**
 * 链接协议白名单:http/https/mailto 与相对链接(含 / # ? ./ ../ 与协议相对)。
 * 其余一切 scheme(javascript:/data:/vbscript:/file: 等)返回 null → 按原始文本降级。
 */
export function safeMarkdownHref(rawUrl: string): string | null {
  const url = String(rawUrl ?? '')
    // eslint-disable-next-line no-control-regex -- 有意剥离控制字符,防 \t 混淆 scheme 判定
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (url === '') {
    return null;
  }
  if (/^(https?:\/\/|mailto:)/i.test(url)) {
    return url;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
    return null;
  }
  return url;
}

/** 单行行内解析:占位符保护在外层完成后,这里做 token 扫描并递归嵌套(深度受限)。 */
function renderInlineNodes(src: string, codes: string[], keyBase: string, depth: number): ReactNode[] {
  const tokenRe = new RegExp(INLINE_TOKEN_SRC, 'g');
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let seq = 0;
  let match: RegExpExecArray | null;

  const pushPlain = (text: string): void => {
    if (text === '') {
      return;
    }
    for (const node of restoreInlineCodes(text, codes, `${keyBase}t${seq++}-`)) {
      nodes.push(node);
    }
  };

  while ((match = tokenRe.exec(src)) !== null) {
    const raw = match[0];
    const tokenEnd = tokenRe.lastIndex;
    if (match.index > cursor) {
      pushPlain(src.slice(cursor, match.index));
    }
    cursor = tokenEnd;

    if (match[1] !== undefined || match[2] !== undefined) {
      // **粗体** / ~~删除线~~:内容递归解析
      const content = match[1] ?? match[2] ?? '';
      if (depth >= INLINE_DEPTH_MAX) {
        pushPlain(raw);
        continue;
      }
      const inner = renderInlineNodes(content, codes, `${keyBase}n${seq++}-`, depth + 1);
      if (match[1] !== undefined) {
        nodes.push(<b key={`${keyBase}b${seq++}`}>{inner}</b>);
      } else {
        nodes.push(<del key={`${keyBase}d${seq++}`}>{inner}</del>);
      }
      continue;
    }

    if (match[3] !== undefined || match[4] !== undefined) {
      // *斜体* 与 _斜体_:词内保护 — 定界符两侧若贴字母/数字/下划线则不开强调。
      // 防 snake_case / __init__ / 2*3*4 乘法与 glob 被误判;CJK 非 word char 不受影响。
      const before = match.index > 0 ? src.charAt(match.index - 1) : '';
      const after = src.charAt(tokenEnd);
      if (isWordChar(before) || isWordChar(after)) {
        // 假匹配不能整段消费:__init__ 的尾部下划线若被吃掉,后续独立的 _ok_ 会失去开定界符。
        // 只确认开定界符为普通文本,从下一字符重新扫描;单个 token 的 lookahead 仍有 INLINE_EM_MAX 上界。
        pushPlain(src.charAt(match.index));
        cursor = match.index + 1;
        tokenRe.lastIndex = cursor;
        continue;
      }
      if (depth >= INLINE_DEPTH_MAX) {
        pushPlain(raw);
        continue;
      }
      const inner = renderInlineNodes(match[3] ?? match[4] ?? '', codes, `${keyBase}n${seq++}-`, depth + 1);
      nodes.push(<em key={`${keyBase}e${seq++}`}>{inner}</em>);
      continue;
    }

    // [文字](链接):协议校验失败按原始文本降级(v1 行为一致)
    const href = safeMarkdownHref(match[6] ?? '');
    if (href === null) {
      pushPlain(raw);
      continue;
    }
    const labelNodes =
      depth >= INLINE_DEPTH_MAX
        ? restoreInlineCodes(match[5] ?? '', codes, `${keyBase}lc${seq}-`)
        : renderInlineNodes(match[5] ?? '', codes, `${keyBase}n${seq++}-`, depth + 1);
    nodes.push(
      <a
        key={`${keyBase}a${seq++}`}
        className="chat-md-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {labelNodes}
      </a>,
    );
  }
  if (cursor < src.length) {
    pushPlain(src.slice(cursor));
  }
  return nodes;
}

/** 行内解析入口:先摘行内码占位,再做格式扫描。 */
function renderInline(src: string, keyBase: string): ReactNode[] {
  const codes: string[] = [];
  const text = protectInlineCodes(src, codes);
  return renderInlineNodes(text, codes, keyBase, 0);
}

/* ═══════════════ 零依赖词法着色 ═══════════════ */

type TokenType =
  | ''
  | 'kw'
  | 'str'
  | 'num'
  | 'com'
  | 'key'
  | 'fn'
  | 'var'
  | 'flg'
  | 'dec'
  | 'add'
  | 'del'
  | 'hunk'
  | 'meta';

interface Token {
  t: TokenType;
  s: string;
}

type Rule = [TokenType, string];

/*
 * 词法规则全部为「无嵌套量词」安全正则:
 *  - 字符串用 (?:[^"\\]|\\.)* 习语,每步确定性消费,线性;
 *  - 未闭合字符串/注释用 (?:终结符|$) 或前瞻 \n 兜底,单次扫描即停,
 *    避免流式中途的残缺代码引发重复扫描到尾;
 *  - 组合扫描取全行最早命中位置,同位置按规则顺序取胜(注释/字符串优先于关键字)。
 */

const DQ_STR = '"(?:[^"\\\\\\n]|\\\\.)*(?:"|(?=\\n)|$)';
const SQ_STR = "'(?:[^'\\\\\\n]|\\\\.)*(?:'|(?=\\n)|$)";

const TS_RULES: Rule[] = [
  ['com', '\\/\\/[^\\n]*'],
  ['com', '\\/\\*[\\s\\S]*?(?:\\*\\/|$)'],
  ['str', '`(?:[^`\\\\]|\\\\.)*(?:`|$)'],
  ['str', DQ_STR],
  ['str', SQ_STR],
  [
    'kw',
    '\\b(?:abstract|any|as|async|await|boolean|break|case|catch|class|const|continue|declare|default|delete|do|else|enum|export|extends|false|finally|for|from|function|get|if|implements|import|in|instanceof|interface|is|keyof|let|namespace|never|new|null|number|of|private|protected|public|readonly|return|satisfies|set|static|string|super|switch|this|throw|true|try|type|typeof|undefined|unknown|var|void|while|yield)\\b',
  ],
  ['num', '\\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?n?)\\b'],
  ['fn', '[A-Za-z_$][A-Za-z0-9_$]*(?=\\s*\\()'],
];

const GO_RULES: Rule[] = [
  ['com', '\\/\\/[^\\n]*'],
  ['com', '\\/\\*[\\s\\S]*?(?:\\*\\/|$)'],
  ['str', '`[^`]*(?:`|$)'],
  ['str', DQ_STR],
  ['str', "'(?:[^'\\\\\\n]|\\\\.)*'"],
  [
    'kw',
    '\\b(?:break|case|chan|const|continue|default|defer|else|fallthrough|false|for|func|go|goto|if|import|interface|iota|map|nil|package|range|return|select|struct|switch|true|type|var)\\b',
  ],
  ['num', '\\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)\\b'],
  ['fn', '[A-Za-z_][A-Za-z0-9_]*(?=\\s*\\()'],
];

const PY_RULES: Rule[] = [
  ['com', '#[^\\n]*'],
  ['str', '"""[\\s\\S]*?(?:"""|$)'],
  ['str', "'''[\\s\\S]*?(?:'''|$)"],
  ['str', DQ_STR],
  ['str', SQ_STR],
  [
    'kw',
    '\\b(?:False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield)\\b',
  ],
  ['num', '\\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)\\b'],
  ['dec', '@[A-Za-z_][A-Za-z0-9_]*'],
  ['fn', '[A-Za-z_][A-Za-z0-9_]*(?=\\s*\\()'],
];

const BASH_RULES: Rule[] = [
  ['com', '#[^\\n]*'],
  ['str', '"(?:[^"\\\\]|\\\\.)*(?:"|$)'],
  ['str', "'[^']*(?:'|$)"],
  ['var', '\\$(?:\\{[^}\\n]*\\}|[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@#?$!*])'],
  [
    'kw',
    '\\b(?:bg|break|case|cd|declare|do|done|echo|elif|else|esac|eval|exec|exit|export|false|fg|fi|for|function|if|in|jobs|kill|local|printf|read|readonly|return|select|set|shift|shopt|source|test|then|trap|true|typeset|umask|unalias|unset|until|wait|while)\\b',
  ],
  ['flg', '--?[A-Za-z][A-Za-z0-9-]*'],
];

const JSON_RULES: Rule[] = [
  ['key', '"(?:[^"\\\\\\n]|\\\\.)*"(?=\\s*:)'],
  ['str', DQ_STR],
  ['num', '-?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?'],
  ['kw', '\\b(?:true|false|null)\\b'],
];

/** 组合规则为正则并扫描产出 token 流;全程线性,空匹配有前进守卫。 */
function buildTokenizer(rules: Rule[]): (code: string) => Token[] {
  const re = new RegExp(rules.map((rule) => `(${rule[1]})`).join('|'), 'g');
  return (code: string): Token[] => {
    const tokens: Token[] = [];
    let cursor = 0;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null) {
      if (match[0] === '') {
        re.lastIndex += 1;
        continue;
      }
      if (match.index > cursor) {
        tokens.push({ t: '', s: code.slice(cursor, match.index) });
      }
      let type: TokenType = '';
      for (let gi = 0; gi < rules.length; gi++) {
        if (match[gi + 1] !== undefined) {
          type = rules[gi][0];
          break;
        }
      }
      tokens.push({ t: type, s: match[0] });
      cursor = re.lastIndex;
    }
    if (cursor < code.length) {
      tokens.push({ t: '', s: code.slice(cursor) });
    }
    return tokens;
  };
}

/** diff/patch:行首语义着色(+/−/@@/元信息),无需正则词法。 */
function tokenizeDiff(code: string): Token[] {
  const tokens: Token[] = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (i > 0) {
      tokens.push({ t: '', s: '\n' });
    }
    if (ln === '') {
      continue;
    }
    let type: TokenType = '';
    if (ln.startsWith('+++') || ln.startsWith('---')) {
      type = 'meta';
    } else if (ln.startsWith('+')) {
      type = 'add';
    } else if (ln.startsWith('-')) {
      type = 'del';
    } else if (ln.startsWith('@@')) {
      type = 'hunk';
    } else if (/^(?:diff |index |new file|deleted file|similarity|rename |Binary|old mode|new mode)/.test(ln)) {
      type = 'meta';
    }
    tokens.push({ t: type, s: ln });
  }
  return tokens;
}

/** 语言别名 → 着色器 canonical id。未命中一律安全降级为纯文本。 */
const LANG_ALIAS: Record<string, string> = {
  ts: 'ts',
  typescript: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  javascript: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  node: 'js',
  go: 'go',
  golang: 'go',
  py: 'python',
  python: 'python',
  python3: 'python',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  shellscript: 'bash',
  console: 'bash',
  terminal: 'bash',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  diff: 'diff',
  patch: 'diff',
};

const tokenizerCache: Partial<Record<string, (code: string) => Token[]>> = {};

function getTokenizer(canonical: string): ((code: string) => Token[]) | null {
  const cached = tokenizerCache[canonical];
  if (cached) {
    return cached;
  }
  let built: ((code: string) => Token[]) | null = null;
  switch (canonical) {
    case 'ts':
    case 'js':
      built = buildTokenizer(TS_RULES);
      break;
    case 'go':
      built = buildTokenizer(GO_RULES);
      break;
    case 'python':
      built = buildTokenizer(PY_RULES);
      break;
    case 'bash':
      built = buildTokenizer(BASH_RULES);
      break;
    case 'json':
      built = buildTokenizer(JSON_RULES);
      break;
    case 'diff':
      built = tokenizeDiff;
      break;
    default:
      built = null;
  }
  if (built) {
    tokenizerCache[canonical] = built;
  }
  return built;
}

/** 把 token 流按 \n 切成行(多行 token 在边界处拆半),供折叠切片安全使用。 */
function splitTokenLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]];
  for (const tok of tokens) {
    let start = 0;
    let idx = tok.s.indexOf('\n');
    while (idx !== -1) {
      if (idx > start) {
        lines[lines.length - 1].push({ t: tok.t, s: tok.s.slice(start, idx) });
      }
      lines.push([]);
      start = idx + 1;
      idx = tok.s.indexOf('\n', start);
    }
    if (start < tok.s.length) {
      lines[lines.length - 1].push({ t: tok.t, s: tok.s.slice(start) });
    }
  }
  return lines;
}

/** token 行 → React 节点(行间以 \n 文本连接,pre 自然换行)。 */
function renderTokenLines(lines: Token[][], keyBase: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  lines.forEach((pieces, li) => {
    if (li > 0) {
      nodes.push('\n');
    }
    pieces.forEach((piece, pi) => {
      if (piece.t === '') {
        nodes.push(piece.s);
      } else {
        nodes.push(
          <span key={`${keyBase}${li}-${pi}`} className={`chat-md-tk-${piece.t}`}>
            {piece.s}
          </span>,
        );
      }
    });
  });
  return nodes;
}

/* ═══════════════ 复制(v1 机制,不变) ═══════════════ */

const COPY_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

const CHECK_ICON = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

/** execCommand 兜底复制(老浏览器 / 非 secure context)。 */
function fallbackCopyText(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 剪贴板 API + execCommand 兜底;成功回调用于图标变绿勾反馈。 */
function copyText(text: string, onDone: () => void): void {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard
      .writeText(text)
      .then(onDone)
      .catch(() => {
        if (fallbackCopyText(text)) {
          onDone();
        }
      });
    return;
  }
  if (fallbackCopyText(text)) {
    onDone();
  }
}

/* ═══════════════ 围栏代码块 v2 ═══════════════ */

export interface CodeBlockProps {
  code: string;
  /** 规范化前的语言 id(小写);null 表示围栏无 info 串 */
  lang: string | null;
}

/**
 * 围栏代码块 v2:
 *  - 顶部 44px 条:左侧 mono 语言角标,右侧复制钮(chat.css 绝对定位原位复用);
 *  - 已知语言零依赖词法着色;diff 行首 +/-/@@ 语义着色;未知语言纯文本降级;
 *  - 超 30 行默认折叠为前 30 行 + 「+N 行已折叠 · 点击展开全部」胶囊(单向展开);
 *  - 复制恒为完整原文,复制成功图标变绿勾 600ms 回落。
 */
function CodeBlock({ code, lang }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => window.clearTimeout(timerRef.current);
  }, []);

  const canonical = lang !== null ? (LANG_ALIAS[lang] ?? null) : null;

  const highlighted = useMemo<Token[][] | null>(() => {
    if (canonical === null || code.length > HIGHLIGHT_MAX_CHARS) {
      return null;
    }
    try {
      const tokenizer = getTokenizer(canonical);
      if (!tokenizer) {
        return null;
      }
      return splitTokenLines(tokenizer(code));
    } catch {
      return null;
    }
  }, [code, canonical]);

  const lineCount = useMemo(() => {
    if (highlighted) {
      return highlighted.length;
    }
    if (code === '') {
      return 1;
    }
    return code.split('\n').length;
  }, [code, highlighted]);

  const collapsible = lineCount > CODE_COLLAPSE_LINES;
  const collapsed = collapsible && !expanded;
  const hiddenCount = lineCount - CODE_COLLAPSE_LINES;

  const content = useMemo<ReactNode>(() => {
    if (highlighted) {
      const rows = collapsed ? highlighted.slice(0, CODE_COLLAPSE_LINES) : highlighted;
      return renderTokenLines(rows, 'cb');
    }
    if (collapsed) {
      return code.split('\n').slice(0, CODE_COLLAPSE_LINES).join('\n');
    }
    return code;
  }, [highlighted, collapsed, code]);

  const handleCopy = (): void => {
    copyText(code, () => {
      setCopied(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), COPY_RESET_MS);
    });
  };

  const label = canonical ?? lang ?? 'text';

  return (
    <div className="chat-md-code">
      <div className="chat-md-codebar">
        <span className="chat-md-lang">{label}</span>
        <button
          type="button"
          className={copied ? 'chat-md-copy copied' : 'chat-md-copy'}
          aria-label={copied ? '已复制' : '复制代码'}
          onClick={handleCopy}
        >
          {copied ? CHECK_ICON : COPY_ICON}
        </button>
      </div>
      <pre className="chat-md-pre">{content}</pre>
      {collapsed && (
        <button type="button" className="chat-md-more" onClick={() => setExpanded(true)}>
          +{hiddenCount} 行已折叠 · 点击展开全部
        </button>
      )}
    </div>
  );
}

/* ═══════════════ 表格 / 引用辅助 ═══════════════ */

/** 表格行切分:支持 `\|` 转义;首尾空 pipe 剥离;单元格 trim。 */
function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) {
    s = s.slice(1);
  }
  if (s.endsWith('|') && !s.endsWith('\\|')) {
    s = s.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (ch === '\\' && i + 1 < s.length && s.charAt(i + 1) === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  return cells.map((cell) => cell.trim());
}

type TableAlign = 'left' | 'center' | 'right';

/** 分隔行解析:`:?-+:?` 单元格阵列 → 列对齐表;非分隔行返回 null。 */
function parseTableDelimiter(line: string): (TableAlign | null)[] | null {
  if (!line.includes('-')) {
    return null;
  }
  const cells = splitTableRow(line);
  if (cells.length === 0) {
    return null;
  }
  const aligns: (TableAlign | null)[] = [];
  for (const raw of cells) {
    const cell = raw.replace(/\s/g, '');
    if (!TABLE_DELIM_CELL_RE.test(cell)) {
      return null;
    }
    const lead = cell.startsWith(':');
    const trail = cell.endsWith(':');
    aligns.push(lead && trail ? 'center' : trail ? 'right' : lead ? 'left' : null);
  }
  return aligns;
}

/** 闭合围栏判定:同字符、长度 ≥ 开口、其后仅空白。 */
function isFenceClose(line: string, ch: string, openLen: number): boolean {
  let i = 0;
  while (i < line.length && (line.charAt(i) === ' ' || line.charAt(i) === '\t')) {
    i += 1;
  }
  let run = 0;
  while (i < line.length && line.charAt(i) === ch) {
    run += 1;
    i += 1;
  }
  if (run < openLen) {
    return false;
  }
  while (i < line.length) {
    if (line.charAt(i) !== ' ' && line.charAt(i) !== '\t') {
      return false;
    }
    i += 1;
  }
  return true;
}

/** 围栏 info 串 → 语言 id(首词小写,白名单字符);非法/为空返回 null。 */
function parseFenceLang(info: string): string | null {
  const word = info.trim().split(/\s+/)[0] ?? '';
  if (word === '' || !LANG_ID_RE.test(word)) {
    return null;
  }
  return word.toLowerCase();
}

/* ═══════════════ 块级解析 ═══════════════ */

interface ParseState {
  seq: number;
}

function parseBlocks(lines: string[], depth: number, st: ParseState): ReactNode[] {
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length === 0) {
      return;
    }
    const base = `md${st.seq++}`;
    const content: ReactNode[] = [];
    paragraph.forEach((line, index) => {
      if (index > 0) {
        content.push('\n');
      }
      for (const node of renderInline(line, `${base}l${index}-`)) {
        content.push(node);
      }
    });
    blocks.push(<span key={base}>{content}</span>);
    paragraph = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) {
      break;
    }

    // ── 围栏代码块:``` / ~~~,长度感知闭合,未闭合渲染到结尾(流式安全) ──
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      flushParagraph();
      const run = fenceMatch[1];
      const ch = run.charAt(0);
      const openLen = run.length;
      const lang = parseFenceLang(fenceMatch[2] ?? '');
      const buffer: string[] = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i], ch, openLen)) {
        buffer.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // 跳过闭合围栏
      }
      blocks.push(<CodeBlock key={`md${st.seq++}`} code={buffer.join('\n')} lang={lang} />);
      continue;
    }

    // ── GFM 表格:当前行含 | 且下一行是分隔行,且列数一致 ──
    if (line.includes('|') && i + 1 < lines.length) {
      const nextLine = lines[i + 1];
      const aligns = nextLine !== undefined ? parseTableDelimiter(nextLine) : null;
      if (aligns !== null) {
        const headerCells = splitTableRow(line);
        if (headerCells.length === aligns.length) {
          flushParagraph();
          const base = `md${st.seq++}`;
          const rows: string[][] = [];
          i += 2;
          while (i < lines.length) {
            const rowLine = lines[i];
            if (rowLine === undefined || rowLine.trim() === '' || !rowLine.includes('|')) {
              break;
            }
            const cells = splitTableRow(rowLine);
            if (cells.length > aligns.length) {
              rows.push(cells.slice(0, aligns.length));
            } else {
              while (cells.length < aligns.length) {
                cells.push('');
              }
              rows.push(cells);
            }
            i += 1;
          }
          blocks.push(
            <div key={base} className="chat-md-tablewrap">
              <table className="chat-md-table">
                <thead>
                  <tr>
                    {headerCells.map((cell, ci) => {
                      const align = aligns[ci];
                      return (
                        <th key={ci} style={align ? { textAlign: align } : undefined}>
                          {renderInline(cell, `${base}h${ci}-`)}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((cells, ri) => (
                    <tr key={ri}>
                      {cells.map((cell, ci) => {
                        const align = aligns[ci];
                        return (
                          <td key={ci} style={align ? { textAlign: align } : undefined}>
                            {renderInline(cell, `${base}r${ri}c${ci}-`)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>,
          );
          continue;
        }
      }
    }

    // ── 列表(v1 行为不变:连续行聚合,含 P0-2 越界守卫) ──
    const ulMatch = line.match(UL_ITEM_RE);
    if (ulMatch) {
      flushParagraph();
      const base = `md${st.seq++}`;
      const items: ReactNode[] = [];
      let index = 0;
      while (i < lines.length) {
        const current = lines[i];
        if (current === undefined) {
          break;
        }
        const itemMatch = current.match(UL_ITEM_RE);
        if (!itemMatch) {
          break;
        }
        items.push(<li key={index}>{renderInline(itemMatch[1], `${base}i${index}-`)}</li>);
        index += 1;
        i += 1;
      }
      blocks.push(
        <ul key={base} className="chat-md-ul">
          {items}
        </ul>,
      );
      continue;
    }

    const olMatch = line.match(OL_ITEM_RE);
    if (olMatch) {
      flushParagraph();
      const base = `md${st.seq++}`;
      const items: ReactNode[] = [];
      let index = 0;
      while (i < lines.length) {
        const current = lines[i];
        if (current === undefined) {
          break;
        }
        const itemMatch = current.match(OL_ITEM_RE);
        if (!itemMatch) {
          break;
        }
        items.push(<li key={index}>{renderInline(itemMatch[1], `${base}i${index}-`)}</li>);
        index += 1;
        i += 1;
      }
      blocks.push(
        <ol key={base} className="chat-md-ol">
          {items}
        </ol>,
      );
      continue;
    }

    // ── 标题 H1-H4(v1 的 H1/H2 之上补 H3/H4;闭合 # 序列剥离) ──
    const heading = line.match(HEADING_RE);
    if (heading) {
      flushParagraph();
      const base = `md${st.seq++}`;
      const level = heading[1].length;
      const text = (heading[2] ?? '').replace(/\s+#+$/, '');
      blocks.push(
        <div key={base} className={`chat-md-h${level}`}>
          {renderInline(text, `${base}t-`)}
        </div>,
      );
      i += 1;
      continue;
    }

    // ── 水平线 ──
    if (HR_RE.test(line)) {
      flushParagraph();
      blocks.push(<hr key={`md${st.seq++}`} className="chat-md-hr" />);
      i += 1;
      continue;
    }

    // ── 引用块:连续 > 行聚合,剥离一层后递归块级解析(深度上限) ──
    const quoteMatch = depth < QUOTE_DEPTH_MAX ? line.match(QUOTE_RE) : null;
    if (quoteMatch) {
      flushParagraph();
      const base = `md${st.seq++}`;
      const inner: string[] = [];
      while (i < lines.length) {
        const current = lines[i];
        if (current === undefined) {
          break;
        }
        const qm = current.match(QUOTE_RE);
        if (!qm) {
          break;
        }
        inner.push(qm[1]);
        i += 1;
      }
      blocks.push(
        <blockquote key={base} className="chat-md-quote">
          {parseBlocks(inner, depth + 1, st)}
        </blockquote>,
      );
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  flushParagraph();
  return blocks;
}

/**
 * 把 markdown 文本解析为 React 元素树(v1 导出签名不变)。
 * 返回块级元素数组(带 key),由调用方放进带 pre-wrap 的容器;
 * 容器加 streaming 修饰类后,::after 光标自然落在末行行尾。
 */
export function renderMarkdownLite(text: string): ReactNode {
  // Normalize CRLF/CR line endings up front: a trailing \r would otherwise
  // leak into list items, inline code and headings.
  const lines = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const st: ParseState = { seq: 0 };
  return parseBlocks(lines, 0, st);
}

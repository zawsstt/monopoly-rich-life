#!/usr/bin/env node
/* Tier 1 — 静态完整性与清单门禁（零外部依赖，耗时 <3s）
 * 用法：node tools/check-static.mjs [--allow-stale-sizes] [--no-eslint]
 *
 * 检查项：
 *   1. 全仓库 .js/.mjs 语法校验（node --check）+ index.html 内联 <script> 语法校验
 *   2. ESLint --quiet 校验（自动提取跨文件全局声明，检查 no-undef / no-redeclare / no-dupe-keys 等）
 *   3. DOM ID 完整性（无重复静态 ID；所有 JS ID 引用均指向 index.html 静态 ID 或 JS 动态 ID）
 *   4. 本地素材与 3D 注册矩阵完整性（index.html / css/style.css / src/*.js / 角色 / 骰子 / BGM / 22×2 地产）
 *   5. window.* 跨脚本导出一致性（防止顶层 const 漏挂 window 导致 window.V3D / window.SUPA_RTC / window.PSA 失效）
 *   6. index.html data-size 与磁盘实际字节数同步校验（可加 --allow-stale-sizes 仅告警） */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { argv, exit } from 'node:process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const ALLOW_STALE_SIZES = argv.includes('--allow-stale-sizes');
const SKIP_ESLINT = argv.includes('--no-eslint');

const errors = [];
const warnings = [];
const fail = msg => errors.push(msg);
const warn = msg => warnings.push(msg);

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p.split(sep).join('/'));
  }
  return out;
}

const html = readFileSync('index.html', 'utf8');
const css = readFileSync('css/style.css', 'utf8');
const srcFiles = walk('src').filter(f => f.endsWith('.js')).sort();
const modelFiles = walk('assets/models').filter(f => f.endsWith('.js')).sort();
const toolFiles = walk('tools').filter(f => f.endsWith('.mjs') || f.endsWith('.js')).sort();
const libFiles = walk('js').filter(f => f.endsWith('.js')).sort();

/* ---------- 1. JS 语法校验 + index.html 内联脚本校验 ---------- */
const allJsFiles = [...srcFiles, ...modelFiles, ...toolFiles, ...libFiles];
let syntaxOk = 0;
for (const f of allJsFiles) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    syntaxOk++;
  } catch (e) {
    fail(`[syntax] ${f}: ${(e.stderr || e.message).toString().trim()}`);
  }
}

const inlineScripts = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)]
  .filter(m => !m[0].includes('type="text/plain"'));
inlineScripts.forEach((m, idx) => {
  try {
    new vm.Script(m[1], { filename: `index.html#inline-${idx}` });
  } catch (e) {
    fail(`[syntax] index.html inline <script>[${idx}]: ${e.message}`);
  }
});

/* ---------- 2. ESLint 静态检查（动态收集跨文件全局符号） ---------- */
if (!SKIP_ESLINT) {
  let hasEslint = false;
  try {
    execFileSync('eslint', ['--version'], { stdio: 'pipe' });
    hasEslint = true;
  } catch {
    warn('[eslint] eslint binary not found on PATH; skipped');
  }

  if (hasEslint) {
    const globalsSet = new Set([
      // Standard browser globals
      'window', 'document', 'navigator', 'location', 'history', 'screen', 'localStorage', 'sessionStorage',
      'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
      'performance', 'fetch', 'Headers', 'Request', 'Response', 'URL', 'URLSearchParams', 'AbortController',
      'WebSocket', 'RTCPeerConnection', 'RTCSessionDescription', 'RTCIceCandidate', 'Audio', 'Image', 'Blob', 'FileReader',
      'TextDecoder', 'TextEncoder', 'AudioContext', 'webkitAudioContext', 'MutationObserver', 'ResizeObserver',
      'IntersectionObserver', 'CustomEvent', 'Event', 'MouseEvent', 'KeyboardEvent', 'TouchEvent', 'PointerEvent',
      'HTMLElement', 'Element', 'Node', 'HTMLCanvasElement', 'HTMLVideoElement', 'HTMLAudioElement', 'CanvasRenderingContext2D',
      'DOMMatrix', 'CSS', 'getComputedStyle', 'matchMedia', 'devicePixelRatio', 'innerWidth', 'innerHeight',
      'alert', 'confirm', 'prompt', 'crypto', 'btoa', 'atob', 'queueMicrotask', 'structuredClone', 'Intl',
      'self', 'top', 'parent', 'frames', 'scrollTo', 'scrollBy', 'pageXOffset', 'pageYOffset', 'visualViewport',
      'THREE', 'SB', 'A', 'showBoardBoot', 'hideBoardBoot',
    ]);

    // Auto-discover top-level declarations in src/*.js + window.* exports across src/ & assets/models/
    for (const f of [...srcFiles, ...modelFiles]) {
      const txt = readFileSync(f, 'utf8');
      for (const line of txt.split('\n')) {
        const tm = line.match(/^(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/);
        if (tm) globalsSet.add(tm[1]);
        for (const wm of line.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\s*(?:=(?!=)|\|\|=)/g)) {
          globalsSet.add(wm[1]);
        }
      }
    }

    const globalsObj = {};
    for (const g of globalsSet) globalsObj[g] = 'writable';

    const tmpDir = mkdtempSync(join(tmpdir(), 'mrl-lint-'));
    const cfgPath = join(tmpDir, 'eslint.config.mjs');
    try {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(cfgPath, `export default [
  {
    files: ["src/**/*.js", "assets/models/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: ${JSON.stringify(globalsObj)}
    },
    rules: {
      "no-undef": "error",
      "no-redeclare": ["error", { "builtinGlobals": false }],
      "no-dupe-keys": "error",
      "no-dupe-args": "error",
      "no-duplicate-case": "error",
      "no-func-assign": "error",
      "no-const-assign": "error",
      "no-global-assign": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
      "no-shadow-restricted-names": "error"
    }
  },
  {
    files: ["tools/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        process: "readonly", console: "readonly", fetch: "readonly", WebSocket: "readonly",
        setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly",
        setImmediate: "readonly", clearImmediate: "readonly", queueMicrotask: "readonly",
        URL: "readonly", Buffer: "readonly", AbortController: "readonly",
        TextDecoder: "readonly", TextEncoder: "readonly"
      }
    },
    rules: {
      "no-undef": "error",
      "no-redeclare": "error",
      "no-dupe-keys": "error",
      "no-unused-vars": ["warn", { "caughtErrors": "none" }]
    }
  }
];\n`);

      try {
        execFileSync('eslint', ['--quiet', '--no-config-lookup', '-c', cfgPath, 'src/', 'assets/models/', 'tools/'], {
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
        });
      } catch (e) {
        const out = ((e.stdout || '') + (e.stderr || '')).trim();
        fail(`[eslint] lint errors found:\n${out}`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

/* ---------- 3. DOM ID 完整性检查 ---------- */
const htmlIds = new Set();
const htmlIdLines = new Map();
for (const m of html.matchAll(/\bid=["']([^"']+)["']/g)) {
  const id = m[1];
  const line = html.slice(0, m.index).split('\n').length;
  htmlIds.add(id);
  if (!htmlIdLines.has(id)) htmlIdLines.set(id, []);
  htmlIdLines.get(id).push(line);
}
for (const [id, lines] of htmlIdLines) {
  if (lines.length > 1) fail(`[dom] duplicate static ID #${id} in index.html lines ${lines.join(', ')}`);
}

const dynIds = new Set();
for (const f of srcFiles) {
  const txt = readFileSync(f, 'utf8');
  for (const m of txt.matchAll(/\bid\s*=\s*\\?["']([a-zA-Z0-9_-]+)\\?["']/g)) dynIds.add(m[1]);
  for (const m of txt.matchAll(/\.id\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/g)) dynIds.add(m[1]);
  for (const m of txt.matchAll(/setAttribute\(\s*['"]id['"]\s*,\s*['"]([a-zA-Z0-9_-]+)['"]/g)) dynIds.add(m[1]);
}

let domRefCount = 0;
for (const f of [...srcFiles, 'index.html']) {
  const lines = readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return;
    const refs = [];
    for (const m of line.matchAll(/getElementById\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/g)) refs.push(m[1]);
    for (const m of line.matchAll(/querySelector(?:All)?\(\s*['"]([^'"]*#[a-zA-Z0-9_-]+[^'"]*)['"]\s*\)/g)) {
      for (const im of m[1].matchAll(/#([a-zA-Z0-9_-]+)/g)) refs.push(im[1]);
    }
    for (const m of line.matchAll(/(?:^|[^\w.$])\$\$?\(\s*['"]([^'"]*#[a-zA-Z0-9_-]+[^'"]*)['"]/g)) {
      for (const im of m[1].matchAll(/#([a-zA-Z0-9_-]+)/g)) refs.push(im[1]);
    }
    for (const id of refs) {
      domRefCount++;
      if (!htmlIds.has(id) && !dynIds.has(id)) {
        fail(`[dom] missing DOM ID #${id} referenced at ${f}:${idx + 1}`);
      }
    }
  });
}

/* ---------- 4. 本地素材路径 & 3D 模型注册校验 ---------- */
const checkFile = (rel, where) => {
  const clean = rel.replace(/^\.\//, '').split('?')[0];
  if (!clean) return;
  if (!existsSync(clean)) fail(`[asset] missing file ${clean} (from ${where})`);
};

for (const m of html.matchAll(/(?:href|src|data-src)="([^"]+)"/g)) {
  if (!/^(https?:|data:|blob:|#)/.test(m[1])) checkFile(m[1], 'index.html');
}
for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
  if (!/^(https?:|data:|blob:|#)/.test(m[1])) {
    checkFile(normalize(join('css', m[1].split('?')[0])).split(sep).join('/'), 'css/style.css');
  }
}
for (const f of srcFiles) {
  const lines = readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) return;
    for (const m of line.matchAll(/['"](assets\/[A-Za-z0-9_./-]+(?:\?v=\d+)?)['"]/g)) {
      if (!m[1].endsWith('/')) checkFile(m[1], `${f}:${idx + 1}`);
    }
  });
}

const chars = ['boss', 'qian', 'tang', 'tu', 'ren', 'doudou'];
for (const c of chars) {
  checkFile(`assets/img/face3_${c}.png`, 'matrix:CHARACTERS');
  checkFile(`assets/img/full3_${c}.png`, 'matrix:CHARACTERS');
  checkFile(`assets/img/pose_${c}_cheer.png`, 'matrix:CHARACTERS');
  checkFile(`assets/img/pose_${c}_hit.png`, 'matrix:CHARACTERS');
  checkFile(`assets/models/glb/${c}.glb`, 'matrix:GLB');
  checkFile(`assets/models/chars3d/${c}.js`, 'matrix:Char3D');
  for (let lv = 1; lv <= 4; lv++) checkFile(`assets/img/b_${c}_${lv}.png`, 'matrix:2D-bld');
}
for (let n = 1; n <= 6; n++) checkFile(`assets/img/dice${n}.png`, 'matrix:dice');
for (let n = 1; n <= 4; n++) checkFile(`assets/audio/bgm_game${n}.mp3`, 'matrix:bgm');

const propTiles = [1, 3, 6, 8, 9, 10, 13, 14, 16, 18, 19, 21, 23, 24, 26, 28, 30, 33, 34, 36, 38, 39];
for (const i of propTiles) {
  const cf = `assets/models/props3d/prop_${i}.js`;
  const mf = `assets/models/boards/modern/props3d/prop_${i}.js`;
  checkFile(cf, 'matrix:Props3D');
  checkFile(mf, 'matrix:Props3DModern');
  if (existsSync(cf) && !new RegExp(`Props3D\\[${i}\\]\\s*=`).test(readFileSync(cf, 'utf8'))) {
    fail(`[model] ${cf} does not register Props3D[${i}]`);
  }
  if (existsSync(mf) && !new RegExp(`Props3DModern\\[${i}\\]\\s*=`).test(readFileSync(mf, 'utf8'))) {
    fail(`[model] ${mf} does not register Props3DModern[${i}]`);
  }
}

/* ---------- 5. window.* 跨脚本导出一致性校验 ---------- */
const windowWrites = new Set([
  // Standard browser globals & index.html inline exports
  'addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'devicePixelRatio',
  'location', 'localStorage', 'sessionStorage', 'navigator', 'document', 'history', 'screen',
  'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'AudioContext', 'webkitAudioContext', 'RTCPeerConnection',
  'webkitRTCPeerConnection', 'WebSocket', 'URL', 'URLSearchParams', 'matchMedia', 'visualViewport',
  'getComputedStyle', 'scrollTo', 'scrollY', 'scrollX', 'pageYOffset', 'confirm', 'alert', 'prompt',
  'THREE', 'console', 'crypto', 'fetch', 'Image', 'Audio', 'Blob', 'MutationObserver', 'ResizeObserver',
  'Intl', 'JSON', 'Math', 'Date', 'Promise', 'Error', 'AbortController', 'TextDecoder', 'TextEncoder',
  'orientation', 'ontouchstart', 'open', 'close', 'focus', 'blur', 'top', 'self', 'parent',
  // index.html & debug test hooks
  'SB', 'A', '__errs', '__bootStart', '__bootMs', '__preloaded', '__lazyThemeManifest',
  '__classicReady', '__modernReady', '__loadBoardTheme', '__assetsSelfCheck',
  'showBoardBoot', 'hideBoardBoot', '__camLock', 'ui',
]);
for (const f of [...srcFiles, ...modelFiles]) {
  const txt = readFileSync(f, 'utf8');
  for (const m of txt.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\s*(?:=(?!=)|\|\|=)/g)) {
    windowWrites.add(m[1]);
  }
}
for (const reqGlobal of ['V3D', 'SUPA_RTC', 'PSA']) {
  if (!windowWrites.has(reqGlobal)) {
    fail(`[globals] window.${reqGlobal} is never assigned (top-level const does not attach to window!)`);
  }
}
for (const f of srcFiles) {
  const lines = readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    const code = line.replace(/\/\/.*$/, '');
    for (const m of code.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\b/g)) {
      const name = m[1];
      if (!windowWrites.has(name)) {
        fail(`[globals] window.${name} read at ${f}:${idx + 1} has no matching window.${name} assignment`);
      }
    }
  });
}

/* ---------- 6. index.html data-size 同步校验 ---------- */
let bootCount = 0;
let staleSizes = 0;
for (const m of html.matchAll(/<script\b[^>]*data-src="([^"]+)"[^>]*>/g)) {
  bootCount++;
  const clean = m[1].split('?')[0];
  const sm = m[0].match(/data-size="(\d+)"/);
  if (!sm || !existsSync(clean)) continue;
  const decl = Number(sm[1]);
  const actual = statSync(clean).size;
  if (decl !== actual) {
    staleSizes++;
    const msg = `[manifest] stale data-size in index.html for ${clean}: declared=${decl}, actual=${actual}`;
    if (ALLOW_STALE_SIZES) warn(msg); else fail(msg);
  }
}

/* ---------- 汇总输出 ---------- */
console.log(
  `[check-static] syntax=${syntaxOk}/${allJsFiles.length} inline=${inlineScripts.length} ` +
  `domRefs=${domRefCount} bootItems=${bootCount} staleSizes=${staleSizes} ` +
  `errors=${errors.length} warnings=${warnings.length}`
);
if (warnings.length) {
  console.warn('Warnings:');
  warnings.forEach(w => console.warn('  - ' + w));
}
if (errors.length) {
  console.error('Errors:');
  errors.forEach(e => console.error('  - ' + e));
  exit(1);
}
console.log('[check-static] PASS');

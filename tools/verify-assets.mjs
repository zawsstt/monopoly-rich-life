#!/usr/bin/env node
/* 素材校验工具：
 *   1) 默认（远端 CDN 终验）：以浏览器实际加载方式（公开 GET，无鉴权）核对 assets/ 下每个文件
 *      用法：node tools/verify-assets.mjs [--retry N] [--strict-net]
 *   2) --local（本地完整性校验，离线可用）：校验 index.html / css/style.css / src/*.js 引用的
 *      全部本地素材、角色矩阵、骰子/BGM 与 22×2 地产 3D 模型均真实存在。
 *      用法：node tools/verify-assets.mjs --local */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, normalize, relative, sep } from 'node:path';
import { argv } from 'node:process';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const REF = 'rzzryotatqucfwtgjcaa';
const PUB = `https://${REF}.supabase.co/storage/v1/object/public/game-assets`;
const ROOTS = ['assets'];

const retryIdx = argv.indexOf('--retry');
const parsedRetry = (retryIdx >= 0 && argv[retryIdx + 1] != null) ? Number(argv[retryIdx + 1]) : 2;
const RETRY = Number.isInteger(parsedRetry) && parsedRetry >= 0 ? parsedRetry : 2;
const LOCAL_ONLY = argv.includes('--local');
const STRICT_NET = argv.includes('--strict-net');

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else out.push(p);
  }
  return out;
}

function runLocalCheck() {
  const missing = [];
  const checked = new Set();
  const checkPath = (rel, where) => {
    const clean = rel.replace(/^\.\//, '').split('?')[0];
    if (!clean || checked.has(clean + '@' + where)) return;
    checked.add(clean + '@' + where);
    if (!existsSync(clean)) missing.push(`${clean} (referenced by ${where})`);
  };

  // 1. index.html href / src / data-src
  const html = readFileSync('index.html', 'utf8');
  for (const m of html.matchAll(/(?:href|src|data-src)="([^"]+)"/g)) {
    const raw = m[1];
    if (/^(https?:|data:|blob:|#)/.test(raw)) continue;
    checkPath(raw, 'index.html');
  }

  // 2. css/style.css url(...)
  const css = readFileSync('css/style.css', 'utf8');
  for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
    const u = m[1];
    if (/^(https?:|data:|blob:|#)/.test(u)) continue;
    const resolved = normalize(join('css', u.split('?')[0])).split(sep).join('/');
    checkPath(resolved, 'css/style.css');
  }

  // 3. src/*.js literal assets/ references
  const srcFiles = ['src/data.js', 'src/sfx.js', 'src/bgm.js', 'src/uix.js', 'src/view3d.js', 'src/main.js'];
  for (const f of srcFiles) {
    if (!existsSync(f)) continue;
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) return;
      for (const m of line.matchAll(/['"](assets\/[A-Za-z0-9_./-]+(?:\?v=\d+)?)['"]/g)) {
        if (!m[1].endsWith('/')) checkPath(m[1], `${f}:${idx + 1}`);
      }
    });
  }

  // 4. Dynamic asset matrices (characters, dice, bgm, classic & modern props)
  const chars = ['boss', 'qian', 'tang', 'tu', 'ren', 'doudou'];
  for (const c of chars) {
    checkPath(`assets/img/face3_${c}.png`, 'dynamic:CHARACTERS');
    checkPath(`assets/img/full3_${c}.png`, 'dynamic:CHARACTERS');
    checkPath(`assets/img/pose_${c}_cheer.png`, 'dynamic:CHARACTERS');
    checkPath(`assets/img/pose_${c}_hit.png`, 'dynamic:CHARACTERS');
    checkPath(`assets/models/glb/${c}.glb`, 'dynamic:GLB');
    checkPath(`assets/models/chars3d/${c}.js`, 'dynamic:Char3D');
    for (let lv = 1; lv <= 4; lv++) checkPath(`assets/img/b_${c}_${lv}.png`, 'dynamic:2D-building');
  }
  for (let n = 1; n <= 6; n++) checkPath(`assets/img/dice${n}.png`, 'dynamic:dice');
  for (let n = 1; n <= 4; n++) checkPath(`assets/audio/bgm_game${n}.mp3`, 'dynamic:bgm');
  checkPath('assets/audio/bgm_menu.mp3', 'dynamic:bgm');

  const propTiles = [1, 3, 6, 8, 9, 10, 13, 14, 16, 18, 19, 21, 23, 24, 26, 28, 30, 33, 34, 36, 38, 39];
  for (const i of propTiles) {
    checkPath(`assets/models/props3d/prop_${i}.js`, 'dynamic:Props3D');
    checkPath(`assets/models/boards/modern/props3d/prop_${i}.js`, 'dynamic:Props3DModern');
  }

  // Check zero-byte files inside index.html boot manifest
  const emptyFiles = [];
  for (const m of html.matchAll(/<script\b[^>]*data-src="([^"]+)"[^>]*>/g)) {
    const clean = m[1].split('?')[0];
    if (existsSync(clean) && statSync(clean).size === 0) emptyFiles.push(clean);
  }

  console.log(`本地素材终验: 校验 ${checked.size} 项 / 缺失 ${missing.length} / 空文件 ${emptyFiles.length}`);
  if (missing.length) {
    console.error('— 本地缺失素材 —');
    missing.forEach(x => console.error('  ' + x));
  }
  if (emptyFiles.length) {
    console.error('— 零字节文件 —');
    emptyFiles.forEach(x => console.error('  ' + x));
  }
  process.exit(missing.length || emptyFiles.length ? 1 : 0);
}

if (LOCAL_ONLY) runLocalCheck();

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function tryN(fn, n) {
  let lastErr;
  for (let i = 0; i < n; i++) {
    try { return await fn(); } catch (e) { lastErr = e || new Error('unknown rejection'); await sleep(400 * (i + 1)); }
  }
  throw lastErr;
}

let nOk = 0, nBad = 0, nNet = 0;
const bad = [], net = [];
for (const root of ROOTS) {
  const files = await walk(root);
  for (const f of files) {
    const rel = relative('.', f).split(sep).join('/');
    const localSize = (await stat(f)).size;
    try {
      const r = await tryN(() => fetch(`${PUB}/${rel}`, { headers: { range: 'bytes=0-0' } }), RETRY + 1);
      if (r.status === 404) { nBad++; bad.push(`${rel} -> 404 不存在`); continue; }
      let size;
      if (r.status === 206) {
        // content-range: bytes 0-0/<total> —— 1 字节探测拿到总长(CDN 对文本走 gzip 时无 content-length,Range 强制 identity)
        const cr = r.headers.get('content-range') || '';
        size = +(cr.match(/\/(\d+)$/)?.[1] || 0);
      } else if (r.status === 200) {
        const cl = +(r.headers.get('content-length') || 0);
        if (cl === localSize) { size = cl; }          // 头里就有正确长度
        else { size = (await r.arrayBuffer()).byteLength; }   // Range 被忽略/分块传输:读实际字节(会整包下载)
      } else { nBad++; bad.push(`${rel} -> HTTP ${r.status}`); continue; }
      if (size === localSize) { nOk++; continue; }
      nBad++; bad.push(`${rel} -> HTTP ${r.status}, 远端 ${size} / 本地 ${localSize}`);
    } catch (e) {
      nNet++; net.push(`${rel}: ${e && e.message ? e.message : String(e)}`);
    }
  }
}
console.log(`\n终验(公开 GET, retry=${RETRY}): OK ${nOk} / 缺损 ${nBad} / 网络未决 ${nNet} / 共 ${nOk + nBad + nNet}`);
if (bad.length) { console.log('— 真实缺失/大小不符 —'); bad.forEach(b => console.log('  ' + b)); }
if (net.length) { console.log('— 网络未决(不判缺失,网络好时重跑)—'); net.forEach(b => console.log('  ' + b)); }
process.exit(bad.length || (STRICT_NET && net.length) ? 1 : 0);

#!/usr/bin/env node
/* 维护 index.html 中全部静态脚本/样式/素材的 ?v= 缓存指纹与 data-size 字节数
 *
 * 用法：
 *   node tools/bump-versions.mjs --check                  只读校验：检查文件存在性与 data-size 同步
 *   node tools/bump-versions.mjs --sync-sizes             同步所有 <script data-src="..." data-size="..."> 字节数
 *   node tools/bump-versions.mjs --changed                自动检测 git 变更文件并对其 ?v= 执行 +1
 *   node tools/bump-versions.mjs --changed --sync-sizes   同时递增变更文件 ?v= 并同步全部 data-size（无参默认）
 *   node tools/bump-versions.mjs --all                    对 index.html 中全部 src/ css/ assets/models/ 版本号 +1
 *   node tools/bump-versions.mjs src/game.js css/style.css 仅对指定路径的 ?v= 执行 +1
 *   可组合 --dry-run 预览改动而不写盘。 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('--')));
const explicitPaths = args.filter(a => !a.startsWith('--')).map(p => p.replace(/^\.\//, ''));

const isCheck = flags.has('--check');
const isDryRun = flags.has('--dry-run');
const isAll = flags.has('--all');
const doSyncSizes = flags.has('--sync-sizes') || (!isCheck && !isAll && !flags.has('--changed') && explicitPaths.length === 0);
const doChanged = flags.has('--changed') || (!isCheck && !isAll && !flags.has('--sync-sizes') && explicitPaths.length === 0);

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let html = readFileSync('index.html', 'utf8');

// 1. Discover every versioned path currently in index.html
const versionedInHtml = new Set();
for (const m of html.matchAll(/(?:data-src|href|src)="([^"?]+)\?v=\d+"/g)) {
  versionedInHtml.add(m[1]);
}

// 2. Check mode (strictly read-only)
if (isCheck) {
  const missing = [];
  const sizeDiffs = [];
  const scriptRe = /<script\b[^>]*data-src="([^"]+)"[^>]*>/g;
  let m;
  let total = 0;
  while ((m = scriptRe.exec(html)) !== null) {
    total++;
    const tag = m[0];
    const clean = m[1].split('?')[0];
    const sm = tag.match(/data-size="(\d+)"/);
    const decl = sm ? Number(sm[1]) : null;
    if (!existsSync(clean)) {
      missing.push(clean);
      continue;
    }
    const actual = statSync(clean).size;
    if (decl !== null && decl !== actual) {
      sizeDiffs.push({ file: clean, decl, actual, diff: actual - decl });
    }
  }
  for (const p of versionedInHtml) {
    if (!existsSync(p)) missing.push(p);
  }
  console.log(`index.html manifest check: ${total} boot items, ${versionedInHtml.size} versioned refs, ${missing.length} missing, ${sizeDiffs.length} stale data-size`);
  if (missing.length) {
    console.error('Missing files:', [...new Set(missing)].join(', '));
  }
  if (sizeDiffs.length) {
    for (const d of sizeDiffs) {
      console.error(`  stale data-size: ${d.file} declared=${d.decl} actual=${d.actual} (${d.diff > 0 ? '+' : ''}${d.diff})`);
    }
  }
  process.exit(missing.length || sizeDiffs.length ? 1 : 0);
}

// 3. Determine target paths to bump ?v=
const targets = new Set();
if (isAll) {
  for (const p of versionedInHtml) {
    if (p.startsWith('src/') || p.startsWith('css/') || p.startsWith('assets/models/')) targets.add(p);
  }
}
if (doChanged) {
  try {
    const out = [
      execFileSync('git', ['diff', '--name-only', 'HEAD'], { encoding: 'utf8' }),
      execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' }),
    ].join('\n');
    for (const line of out.split('\n')) {
      const f = line.trim();
      if (f && versionedInHtml.has(f)) targets.add(f);
    }
  } catch (e) {
    console.warn('[bump-versions] git diff unavailable:', e.message);
  }
}
for (const p of explicitPaths) targets.add(p);

const bumped = [];
for (const f of targets) {
  const re = new RegExp(`((?:data-src|href|src)="${escRe(f)}\\?v=)(\\d+)(")`, 'g');
  let matched = false;
  html = html.replace(re, (_, pre, v, suf) => {
    matched = true;
    const nextV = Number(v) + 1;
    bumped.push(`${f}: v=${v} -> v=${nextV}`);
    return pre + nextV + suf;
  });
  if (!matched && explicitPaths.includes(f)) {
    console.warn(`[bump-versions] warning: no ?v= entry found in index.html for ${f}`);
  }
}

// 4. Sync data-size attributes to exact disk byte lengths
const synced = [];
if (doSyncSizes) {
  html = html.replace(/(<script\b[^>]*data-src="([^"]+)"[^>]*data-size=")(\d+)("[^>]*>)/g, (full, pre, rawSrc, oldSize, suf) => {
    const clean = rawSrc.split('?')[0];
    if (!existsSync(clean)) return full;
    const actual = statSync(clean).size;
    if (Number(oldSize) === actual) return full;
    synced.push(`${clean}: ${oldSize} -> ${actual}`);
    return pre + actual + suf;
  });
}

if (bumped.length) {
  console.log(`Bumped ?v= (${bumped.length}):`);
  bumped.forEach(x => console.log('  ' + x));
}
if (synced.length) {
  console.log(`Synced data-size (${synced.length}):`);
  synced.forEach(x => console.log('  ' + x));
}
if (!bumped.length && !synced.length) {
  console.log('No changes needed.');
  process.exit(0);
}
if (isDryRun) {
  console.log('[dry-run] index.html not modified.');
  process.exit(0);
}

writeFileSync('index.html', html);
console.log('Updated index.html.');

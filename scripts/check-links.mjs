// scripts/check-links.mjs
// 从 index.html 的 PAGES 里抽出全部外链，逐个探活并输出 Markdown 报告。
//
// 用法:
//   node scripts/check-links.mjs
//   node scripts/check-links.mjs --threshold=10          # 硬失败超过 10 个才算 CI 失败
//   node scripts/check-links.mjs --allowlist=a.com,b.com # 已知会挂的域名，不计入失败
//
// "硬失败" = 404 / 410 / 5xx / 连不上；403、429 等算"疑似"，只报告不判死。

import { readFile, appendFile } from 'node:fs/promises';

const TIMEOUT_MS = 15000;
const CONCURRENCY = 6;
const UA = 'Mozilla/5.0 (compatible; zhizhi-link-check/1.0; +https://zhizhi.cn.mt/)';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const THRESHOLD = Number(arg('threshold', '5'));
const allowlist = new Set(arg('allowlist', '').split(',').map((s) => s.trim()).filter(Boolean));

const root = new URL('../index.html', import.meta.url);
const html = await readFile(root, 'utf8');
const match = html.match(/const PAGES = (\[[\s\S]*?\]);/);
if (!match) {
  console.error('❌ 在 index.html 里找不到 const PAGES = [...]; —— 数据格式变了？');
  process.exit(1);
}
const pages = JSON.parse(match[1]);
console.error(`检查 ${pages.length} 条链接…`);

async function probe(url) {
  for (const method of ['HEAD', 'GET']) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method,
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'user-agent': UA },
      });
      clearTimeout(timer);
      // 有些老站不认 HEAD，换 GET 再来一次
      if (method === 'HEAD' && (res.status === 405 || res.status === 501)) continue;
      return { status: res.status, error: '' };
    } catch (err) {
      clearTimeout(timer);
      if (method === 'HEAD') continue;
      return { status: 0, error: err.name === 'AbortError' ? 'timeout' : String(err.message || err) };
    }
  }
  return { status: 0, error: 'unknown' };
}

const queue = pages.slice();
const results = [];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const page = queue.shift();
      const r = await probe(page.url);
      let host = '';
      try { host = new URL(page.url).hostname; } catch { /* ignore */ }
      results.push({ page, host, ...r });
      process.stderr.write('.');
    }
  })
);
process.stderr.write('\n');

const isHardFail = (r) => r.status === 0 || r.status === 404 || r.status === 410 || r.status >= 500;
const hard = results.filter((r) => isHardFail(r) && !allowlist.has(r.host));
const soft = results.filter((r) => !isHardFail(r) && r.status >= 400);

const esc = (s) => String(s).replace(/\|/g, '\\|');
const row = (r) =>
  `| ${esc(r.page.name)} | ${esc(r.page.url)} | ${r.status || 'ERR'} | ${esc(r.error)} |`;
const table = (rows) =>
  rows.length
    ? ['| 名称 | 链接 | 状态 | 说明 |', '|---|---|---|---|', ...rows.map(row)].join('\n')
    : '（无）';

const report = [
  `# 链接巡检 ${new Date().toISOString().slice(0, 10)}`,
  '',
  `共 ${results.length} 条 · 硬失败 **${hard.length}** · 疑似 ${soft.length}`,
  '',
  '## 硬失败',
  '',
  table(hard.sort((a, b) => a.status - b.status)),
  '',
  '## 疑似（403 / 429 等，可能是反爬）',
  '',
  table(soft),
].join('\n');

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, report + '\n');
}
process.exit(hard.length > THRESHOLD ? 1 : 0);

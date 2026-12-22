// 实测入口：每个用例起一个全新的 ST 和浏览器，点真的按钮。怎么跑见 README.md。
//   ST_DIR=/某处/SillyTavern node e2e/run.mjs               全跑
//   ST_DIR=/某处/SillyTavern node e2e/run.mjs 主路线 长聊天    只跑名字里带这些字的
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startFakeModel } from './fake-model.mjs';
import { startSt } from './st.mjs';
import { loadChromium, Tavern } from './ui.mjs';
import { cases } from './cases.mjs';

const stDir = process.env.ST_DIR;
if (!stDir) {
    console.error('要先说 ST 在哪：ST_DIR=/某处/SillyTavern node e2e/run.mjs');
    process.exit(2);
}
const stVersion = JSON.parse(await fs.readFile(path.join(stDir, 'package.json'), 'utf8')).version;
const workDir = process.env.WORK_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'memory-box-e2e-'));
const jobs = Number(process.env.JOBS || 3);
const wanted = process.argv.slice(2);
const list = cases.filter(c => !wanted.length || wanted.some(w => c.name.includes(w)));

const browser = await loadChromium().launch({ args: ['--no-proxy-server'] });
console.log(`ST ${stVersion}，Chromium ${browser.version()}，${list.length} 个用例，数据放在 ${workDir}`);

async function runCase(c, index) {
    const lines = [];
    const failed = [];
    const cleanups = [];
    const pages = [];
    const name = `case-${index}`;
    const dir = path.join(workDir, name);
    const t = {
        dir,
        browser,
        /** 验收一条。不通过也接着往下跑，最后一起报。 */
        check(what, ok, detail = '') {
            lines.push(`   ${ok ? '✓' : '✗'} ${what}${detail !== '' ? `  [${detail}]` : ''}`);
            if (!ok) failed.push(what);
        },
        note(text) { lines.push(`   · ${text}`); },
        async model() {
            const m = await startFakeModel();
            cleanups.push(() => m.stop());
            return m;
        },
        async st(opts = {}) {
            const st = await startSt({ stDir, workDir: dir, name: `st-${cleanups.length}`, cacheDir: path.join(workDir, 'webpack-cache'), pluginDir: process.env.PLUGIN_DIR, ...opts });
            cleanups.push(() => st.stop());
            return st;
        },
        /** 一个全新的浏览器（没有任何缓存），打开 ST。 */
        async tavern(st, { url = st.lanUrl, model, init } = {}) {
            const context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, acceptDownloads: true });
            cleanups.push(() => context.close());
            if (init) await context.addInitScript(init.fn, init.arg);
            const page = await context.newPage();
            pages.push(page);
            const tavern = new Tavern(page, st);
            await tavern.open(url);
            if (model) await tavern.connect(model.url);
            return tavern;
        },
    };
    const began = Date.now();
    try {
        await c.run(t);
    } catch (e) {
        failed.push(`跑到一半断了：${e.message}`);
        lines.push(`   ✗ 跑到一半断了：${e.stack}`);
        for (const [i, p] of pages.entries()) await p.screenshot({ path: path.join(dir, `broken-${i}.png`) }).catch(() => {});
    }
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
    console.log([`${failed.length ? '✗' : '✓'} ${c.name}（${((Date.now() - began) / 1000).toFixed(1)} 秒，${name}）`, ...lines].join('\n'));
    return { name: c.name, failed };
}

const results = [];
const queue = list.map((c, i) => [c, i]);
async function worker() {
    for (let job; (job = queue.shift());) results.push(await runCase(...job));
}
// 第一个先单独跑：让 ST 把前端库编译好，后面的直接用缓存
if (queue.length) results.push(await runCase(...queue.shift()));
await Promise.all(Array.from({ length: jobs }, worker));
await browser.close();

const bad = results.filter(r => r.failed.length);
console.log(`\n${results.length} 个用例，${results.length - bad.length} 个全过，${bad.length} 个有没过的`);
for (const r of bad) console.log(`  ✗ ${r.name}：${r.failed.join('；')}`);
process.exit(bad.length ? 1 : 0);

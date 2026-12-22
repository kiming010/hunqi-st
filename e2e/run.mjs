// 实测入口：每个用例起一个全新的 ST 和浏览器，点真的按钮。怎么跑见 README.md。
//   ST_DIR=/某处/SillyTavern node e2e/run.mjs               全跑
//   ST_DIR=/某处/SillyTavern node e2e/run.mjs 主路线 长聊天    只跑名字里带这些字的
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startFakeModel } from './fake-model.mjs';
import { startSt } from './st.mjs';
import { loadChromium, Tavern } from './ui.mjs';
import { hasScreen, startScreen } from './screen.mjs';
import { cases } from './cases.mjs';

const stDir = process.env.ST_DIR;
if (!stDir) {
    console.error('要先说 ST 在哪：ST_DIR=/某处/SillyTavern node e2e/run.mjs');
    process.exit(2);
}
const stVersion = JSON.parse(await fs.readFile(path.join(stDir, 'package.json'), 'utf8')).version;
const workDir = process.env.WORK_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'memory-box-e2e-'));
const jobs = Number(process.env.JOBS || 3);
const CASE_LIMIT = 90_000;
const wanted = process.argv.slice(2);
const list = cases.filter(c => !wanted.length || wanted.some(w => c.name.includes(w)));

// 没有 UTF-8 的语言环境，Chromium 在 Linux 上认不出中文文件名（选文件、下载都会出错）
const utf8 = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
const browser = await loadChromium().launch({ args: ['--no-proxy-server'], env: utf8 });
console.log(`ST ${stVersion}，Chromium ${browser.version()}，${list.length} 个用例，数据放在 ${workDir}`);

async function runCase(c, index) {
    const lines = [];
    const failed = [];
    const cleanups = [];
    const pages = [];
    const screens = [];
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
        async screen() {
            const s = await startScreen();
            screens.push(s);
            cleanups.push(() => s.stop());
            return s;
        },
        /** 一个全新的浏览器（没有任何缓存），打开 ST。 */
        async tavern(st, { url = st.lanUrl, model, screen, profile, plugin } = {}) {
            const opts = { viewport: { width: 1400, height: 1000 }, acceptDownloads: true };
            // 文件夹路线：有界面的浏览器，用户资料留在 profile 里，关掉再开还认得
            const context = screen
                ? await loadChromium().launchPersistentContext(path.join(dir, profile ?? 'profile'), { ...opts, headless: false, env: screen.env, args: ['--no-proxy-server'] })
                : await browser.newContext(opts);
            let closed = false;
            const close = async () => { if (!closed) { closed = true; await context.close(); } };
            cleanups.push(close);
            const page = await context.newPage();
            pages.push(page);
            const tavern = new Tavern(page, st);
            tavern.close = close;
            await tavern.open(url, { plugin });
            if (model) await tavern.connect(model.url);
            return tavern;
        },
    };
    await fs.rm(dir, { recursive: true, force: true }); // 清掉上次跑剩下的
    await fs.mkdir(dir, { recursive: true });
    const began = Date.now();
    try {
        let timer;
        await Promise.race([c.run(t), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`超过 ${CASE_LIMIT / 1000} 秒还没跑完`)), CASE_LIMIT); })])
            .finally(() => clearTimeout(timer));
    } catch (e) {
        const where = String(e.stack).split('\n').filter(l => l.includes('/e2e/')).join('\n');
        failed.push(`跑到一半断了：${e.message.split('\n')[0]}`);
        lines.push(`   ✗ 跑到一半断了：${e.message.split('\n').slice(0, 4).join('\n')}\n${where}`);
        for (const [i, s] of screens.entries()) await s.shot(path.join(dir, `broken-screen-${i}.png`));
        for (const [i, p] of pages.entries()) await p.screenshot({ path: path.join(dir, `broken-${i}.png`) }).catch(() => {});
    }
    for (const fn of cleanups.reverse()) await Promise.race([fn().catch(() => {}), new Promise(r => setTimeout(r, 8000))]);
    console.log([`${failed.length ? '✗' : '✓'} ${c.name}（${((Date.now() - began) / 1000).toFixed(1)} 秒，${name}）`, ...lines].join('\n'));
    return { name: c.name, failed };
}

const skipped = [];
if (!hasScreen()) {
    for (const c of list.filter(x => x.needsScreen)) skipped.push(list.splice(list.indexOf(c), 1)[0]);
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
for (const c of skipped) console.log(`  － 跳过（这台机器没有 Xvfb / xdotool / ImageMagick）：${c.name}`);
process.exit(bad.length ? 1 : 0);

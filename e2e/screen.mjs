// 文件夹路线要用：起一块虚拟屏幕，开有界面的 Chromium，用 xdotool 操作真的"选文件夹"窗口和"允许编辑"提示。
// 需要 Xvfb、xdotool、ImageMagick（Linux）。没有就跳过文件夹路线的用例。
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const hasScreen = () => ['Xvfb', 'xdotool', 'import'].every(c => spawnSync('which', [c]).status === 0);

export async function startScreen() {
    const x = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1500x1100x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    const num = await new Promise((resolve, reject) => {
        x.stdio[3].once('data', d => resolve(String(d).trim()));
        x.once('exit', () => reject(new Error('Xvfb 起不来')));
    });
    // 没有 UTF-8 的语言环境，Chromium 在 Linux 上读写不了中文文件名
    const env = { ...process.env, DISPLAY: `:${num}`, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
    const xdo = async (...args) => (await run('xdotool', args, { env })).stdout.trim();
    const find = async name => (await xdo('search', '--onlyvisible', '--name', name).catch(() => '')).split('\n').filter(Boolean)[0];
    async function until(fn, what) {
        for (let i = 0; i < 60; i++) {
            const v = await fn();
            if (v) return v;
            await sleep(100);
        }
        throw new Error(`等不到${what}`);
    }

    /** 回答 Chrome 的"允许这个网站编辑文件吗"。默认停在"不允许"上，按 Tab 才是"允许"。 */
    async function answer(allow) {
        await sleep(900); // Chrome 刚弹出来的半秒内不收按键，防误点
        await xdo('windowfocus', '--sync', await until(() => find('Google Chrome|Chromium'), '浏览器窗口'));
        if (allow) await xdo('key', 'Tab');
        await sleep(150);
        await xdo('key', 'Return');
        await sleep(300);
    }

    /**
     * 重开浏览器以后，Chrome 换成三选一的提示：这一次允许 / 每次都允许 / 不允许。
     * 这个提示贴着地址栏左边，位置是固定的。没弹就返回 false。
     */
    async function answerAgain(allow) {
        await sleep(1500);
        const before = await pixel(290, 395);
        if (before !== BUTTON) return false;
        await xdo('mousemove', '290', allow ? '303' : '395');
        await sleep(150);
        await xdo('click', '1');
        await sleep(500);
        return true;
    }
    const BUTTON = 'D3E3FD'; // Chrome 浅色主题里这几个按钮的底色
    const pixel = async (x, y) => (await run('import', ['-window', 'root', '-crop', `1x1+${x - 80}+${y}`, '-depth', '8', 'rgb:-'], { env, encoding: 'buffer' })).stdout.toString('hex').toUpperCase();

    return {
        env,
        answer,
        answerAgain,
        /** 在系统的选文件夹窗口里选 dir，再点"允许"。 */
        async chooseFolder(dir, { allow = true } = {}) {
            await xdo('windowfocus', '--sync', await until(() => find('Select where'), '选文件夹的窗口'));
            await xdo('key', 'ctrl+l');
            await sleep(200);
            await xdo('type', '--delay', '8', dir);
            await sleep(400);
            await xdo('key', 'Delete'); // 去掉自动补全出来的子文件夹名
            await sleep(100);
            await xdo('key', 'Return');
            await until(async () => !await find('Select where'), '选文件夹的窗口关掉');
            await answer(allow);
        },
        /** 拍下整个屏幕（Playwright 的截图拍不到系统窗口和权限提示）。 */
        shot: file => run('import', ['-window', 'root', file], { env }).catch(() => {}),
        /** 等两秒，看选文件夹的窗口有没有出来。 */
        async pickerOpen() {
            for (let i = 0; i < 20; i++) { if (await find('Select where')) return true; await sleep(100); }
            return false;
        },
        async cancelFolder() {
            await xdo('windowfocus', '--sync', await until(() => find('Select where'), '选文件夹的窗口'));
            await xdo('key', 'Escape');
        },
        stop: () => new Promise(r => { x.once('exit', r); x.kill(); }),
    };
}

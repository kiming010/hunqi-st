// 起一个临时的 SillyTavern：数据放在临时文件夹里，插件从这个仓库复制进去。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_FILES = ['manifest.json', 'index.js', 'lib.js', 'style.css'];

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.on('error', reject);
        s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

/** 这台机器自己的局域网地址，不是 localhost，浏览器会把它当成不安全的页面。 */
function lanAddress() {
    for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
    }
    throw new Error('这台机器没有局域网地址，试不了 http 局域网这条路');
}

/**
 * @param {{stDir:string, workDir:string, name:string, cacheDir?:string, lazy?:boolean, plugin?:boolean, pluginDir?:string}} opts
 *   cacheDir：ST 编译好的前端库放在这里，下次起得快
 *   plugin：false 就先不装插件
 *   lazy：打开 ST 的 performance.lazyLoadCharacters
 *   pluginDir：换一个版本的插件来试（比如 git worktree 里的旧版本）
 */
export async function startSt({ stDir, workDir, name, cacheDir, lazy = false, plugin = true, pluginDir = REPO }) {
    const home = path.join(workDir, name);
    const dataRoot = path.join(home, 'data');
    const user = path.join(dataRoot, 'default-user');
    const ext = path.join(user, 'extensions', 'memory-box-st');
    await fs.rm(home, { recursive: true, force: true });
    await fs.mkdir(plugin ? ext : dataRoot, { recursive: true });
    if (plugin) for (const f of PLUGIN_FILES) await fs.copyFile(path.join(pluginDir, f), path.join(ext, f));

    if (cacheDir) await fs.cp(cacheDir, path.join(dataRoot, '_webpack'), { recursive: true }).catch(() => {});

    let config = await fs.readFile(path.join(stDir, 'default', 'config.yaml'), 'utf8');
    const swap = (from, to) => {
        if (!config.includes(from)) throw new Error(`ST 的默认配置变了，找不到：${from}`);
        config = config.replace(from, to);
    };
    // 白名单里只加这台机器自己的地址，外面的机器连不进来
    swap('  - 127.0.0.1\n', `  - 127.0.0.1\n  - ${lanAddress()}\n`);
    swap('  autoDownload: true', '  autoDownload: false');
    if (lazy) swap('lazyLoadCharacters: false', 'lazyLoadCharacters: true');
    const configPath = path.join(home, 'config.yaml');
    await fs.writeFile(configPath, config);

    const port = await freePort();
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const proc = spawn(process.execPath, [
        'server.js', '--dataRoot', dataRoot, '--configPath', configPath,
        '--port', String(port), '--listen', '--browserLaunchEnabled=false',
    ], { cwd: stDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    proc.stdout.on('data', d => { log += d; });
    proc.stderr.on('data', d => { log += d; });

    const local = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 120_000;
    for (;;) {
        if (proc.exitCode !== null) throw new Error(`ST 起不来：\n${log.slice(-3000)}`);
        try { if ((await fetch(local)).ok) break; } catch { /* 还没好 */ }
        if (Date.now() > deadline) { proc.kill(); throw new Error(`ST 两分钟还没起来：\n${log.slice(-3000)}`); }
        await new Promise(r => setTimeout(r, 300));
    }

    if (cacheDir && !await fs.stat(cacheDir).catch(() => null)) {
        await fs.cp(path.join(dataRoot, '_webpack'), cacheDir, { recursive: true });
    }

    return {
        localUrl: `http://localhost:${port}`,
        lanUrl: `http://${lanAddress()}:${port}`,
        user,
        chatsDir: path.join(user, 'chats'),
        charactersDir: path.join(user, 'characters'),
        log: () => log,
        stop: () => new Promise(r => {
            if (proc.exitCode !== null) return r();
            proc.once('exit', r);
            proc.kill('SIGTERM');
            setTimeout(() => proc.kill('SIGKILL'), 5000).unref();
        }),
    };
}

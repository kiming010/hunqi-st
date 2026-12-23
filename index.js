// 记忆盒子 ST 插件（本地模拟版）：存档、整理摘要、唤醒。
// 这一层就是"插头"：把 ST 的东西翻进记忆盒子，再从记忆盒子翻回 ST。
//
// 两种存法：
//   1. 记忆盒子文件夹：浏览器能直接读写文件夹时（电脑上的 Chrome / Edge，页面是 https 或 localhost）
//   2. 存档文件：读写不了文件夹时（http 局域网地址、Firefox、iPhone），下载一个 zip，唤醒时再选这个 zip。
//      zip 里的结构和记忆盒子文件夹一模一样，解压到 U 盘上就是一个记忆盒子。
import {
    saveCharacter, listCharacters, loadCharacter,
    readSummary, writeSummary, summaryStart, summaryFits, chunkMessages, buildSummaryPrompt,
    putSummaryIntoChat, countMessages, countLost, parseJsonl, cleanReply,
    MemDir, zipDir, unzipToDir, findBoxRoot, findAvatarById,
} from './lib.js';

const MODULE = 'memory_box';
const CHUNK_CHARS = 12000;
const ctx = () => SillyTavern.getContext();

let rootDir = null;
let running = false;

// ---------- 浏览器里的小仓库：记住记忆盒子文件夹；没有文件夹时存摘要 ----------

const IDB_NAME = 'memory_box';
const STORE_HANDLES = 'handles';
const STORE_SUMMARIES = 'summaries';

function idb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 2);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_HANDLES)) db.createObjectStore(STORE_HANDLES);
            if (!db.objectStoreNames.contains(STORE_SUMMARIES)) db.createObjectStore(STORE_SUMMARIES);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function idbGet(store, key) {
    try {
        const db = await idb();
        return await new Promise((resolve, reject) => {
            const req = db.transaction(store).objectStore(store).get(key);
            req.onsuccess = () => resolve(req.result ?? null);
            req.onerror = () => reject(req.error);
        });
    } catch {
        return null;
    }
}

async function idbSet(store, key, value) {
    const db = await idb();
    await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

/** 取出某个 TA 存在浏览器里的全部摘要：{ 聊天文件名: 摘要 } */
async function idbSummaries(charId) {
    try {
        const db = await idb();
        return await new Promise((resolve, reject) => {
            const out = {};
            const range = IDBKeyRange.bound(`${charId}\n`, `${charId}\n￿`);
            const req = db.transaction(STORE_SUMMARIES).objectStore(STORE_SUMMARIES).openCursor(range);
            req.onsuccess = () => {
                const cur = req.result;
                if (!cur) return resolve(out);
                out[String(cur.key).slice(charId.length + 1)] = cur.value;
                cur.continue();
            };
            req.onerror = () => reject(req.error);
        });
    } catch {
        return {};
    }
}

// ---------- 记忆盒子文件夹（模拟硬件） ----------

function folderSupported() {
    return window.isSecureContext && typeof window.showDirectoryPicker === 'function';
}

/** 不能读写文件夹时，说清楚是哪种原因。 */
function folderProblem() {
    if (!window.isSecureContext) {
        return '这个页面不是 https（也不是 localhost），浏览器不让直接读写文件夹。可以用"下载存档文件"和"从文件唤醒"。';
    }
    if (typeof window.showDirectoryPicker !== 'function') {
        return '这个浏览器不支持直接读写文件夹（Firefox、Safari、Brave 和大部分手机浏览器都不行）。可以用"下载存档文件"和"从文件唤醒"。';
    }
    return null;
}

async function hasPermission(handle, ask) {
    const opts = { mode: 'readwrite' };
    if (await handle.queryPermission(opts) === 'granted') return true;
    return ask && await handle.requestPermission(opts) === 'granted';
}

async function pickFolder() {
    const problem = folderProblem();
    if (problem) {
        toastr.error(problem, '记忆盒子');
        return null;
    }
    try {
        const handle = await window.showDirectoryPicker({ id: 'memory_box', mode: 'readwrite' });
        rootDir = handle;
        try { await idbSet(STORE_HANDLES, 'root', handle); } catch (e) { console.warn('[记忆盒子] 记不住文件夹，下次要重新选', e); }
        await refreshCharacters();
        return rootDir;
    } catch (e) {
        if (e?.name === 'AbortError') return null;
        if (e?.name === 'SecurityError') {
            throw new Error('浏览器不让弹出选文件夹的窗口。可能是 ST 被套在了别的网页里面（iframe）。可以用"下载存档文件"和"从文件唤醒"。');
        }
        throw e;
    }
}

/** 拿到记忆盒子文件夹：先用记住的（没权限就问一次），没有记住的就让用户选。拿不到返回 null。 */
async function ensureFolder() {
    rootDir ??= await idbGet(STORE_HANDLES, 'root');
    if (!rootDir) return await pickFolder();
    if (await hasPermission(rootDir, false)) return rootDir;
    if (await hasPermission(rootDir, true)) {
        await refreshCharacters(); // 刚拿到权限，这时才读得到里面有谁
        return rootDir;
    }
    toastr.warning('没有读写记忆盒子文件夹的权限。想用文件夹，就再点一次，或者点"选择记忆盒子文件夹"重新选', '记忆盒子', { timeOut: 10000 });
    return null;
}

/** 已经连着、而且不用再问权限的记忆盒子文件夹；没有就是 null。 */
async function connectedFolder() {
    try {
        return rootDir && await hasPermission(rootDir, false) ? rootDir : null;
    } catch {
        return null;
    }
}

// ---------- 摘要存在哪：有文件夹存文件夹，没有存浏览器 ----------

/** 两份摘要里挑新的。 */
const newer = (a, b) => (!b || (a && String(a.updated_at ?? '') >= String(b.updated_at ?? ''))) ? a : b;

async function getSummary(charId, file) {
    const root = folderSupported() ? await ensureFolder() : null;
    const inFolder = root && await readSummary(root, charId, file);
    return newer(inFolder, await idbGet(STORE_SUMMARIES, `${charId}\n${file}`));
}

/** 返回存在了哪里，给用户看。 */
async function putSummary(charId, file, data) {
    const root = await connectedFolder(); // 没给权限的文件夹不算，不然整理完才发现写不进去
    if (root) {
        await writeSummary(root, charId, file, data);
        return '记忆盒子';
    }
    await idbSet(STORE_SUMMARIES, `${charId}\n${file}`, data);
    return '浏览器里（下载存档文件时会一起带上）';
}

/** 从存档里唤醒时，把摘要也记进这个浏览器：再存档时还带得上，再整理时接着往下，不用从头来。 */
async function keepSummaries(charId, summaries) {
    const have = await idbSummaries(charId);
    for (const [file, s] of Object.entries(summaries)) {
        if (newer(have[file], s) === s) await idbSet(STORE_SUMMARIES, `${charId}\n${file}`, s);
    }
}

// ---------- ST 接口 ----------

/** 断网、ST 停了时，浏览器给的是英文的 Failed to fetch，换成看得懂的。 */
async function request(url, init) {
    try {
        return await fetch(url, init);
    } catch (e) {
        throw new Error('连不上酒馆（断网了，或者 ST 停了）。连上以后再点一次就行', { cause: e });
    }
}

async function post(url, body) {
    const res = await request(url, {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${url} 返回 ${res.status}`);
    return res;
}

const postJson = async (url, body) => (await post(url, body)).json();

function currentCharacter() {
    const c = ctx();
    if (c.groupId) return null;
    if (c.characterId === undefined || c.characterId === null) return null;
    const id = Number(c.characterId);
    return c.characters[id] ? id : null;
}

/** ST 没有稳定的角色 ID，记忆盒子自己发一个，写进卡的 data.extensions.memory_box。 */
async function ensureCharId(id) {
    const c = ctx();
    if (typeof c.unshallowCharacter === 'function') await c.unshallowCharacter(id);
    const ch = c.characters[id];
    let charId = ch?.data?.extensions?.[MODULE]?.character_id;
    // 在 ST 里"复制角色"会把 ID 也抄过去。原来那张还在，这张就是复制出来的，要换一个新 ID，免得两张卡存成一个人
    const owner = charId && c.extensionSettings[MODULE]?.map?.[charId];
    const isCopy = owner && owner !== ch.avatar && await findAvatar(charId, { except: ch.avatar }) === owner;
    if (!charId || isCopy) {
        charId = c.uuidv4();
        await c.writeExtensionField(id, MODULE, { character_id: charId });
    }
    rememberAvatar(charId, ch.avatar);
    return charId;
}

function rememberAvatar(charId, avatar) {
    const c = ctx();
    c.extensionSettings[MODULE] ??= {};
    c.extensionSettings[MODULE].map ??= {};
    c.extensionSettings[MODULE].map[charId] = avatar;
    c.saveSettingsDebounced();
}

/** 这家酒馆里是不是已经有这个 TA 了。 */
async function findAvatar(charId, { name, except } = {}) {
    const c = ctx();
    return await findAvatarById(c.characters, charId, {
        avatar: c.extensionSettings[MODULE]?.map?.[charId],
        name,
        except,
        load: async avatar => {
            await c.unshallowCharacter?.(c.characters.findIndex(x => x.avatar === avatar));
            return c.characters.find(x => x.avatar === avatar);
        },
    });
}

/** TA 在 ST 里有哪些聊天文件。ST 读盘出错时照常返回 200 和 {error:true}，要报错，不能当成"没有聊天"。 */
async function listStChats(avatar) {
    await post('/api/chats/get', { avatar_url: avatar, file_name: '' }); // 没有聊天目录也是 {error:true}，先让 ST 建好
    const list = await postJson('/api/characters/chats', { avatar_url: avatar, simple: true });
    if (!Array.isArray(list)) throw new Error('ST 读不出 TA 的聊天列表，先停下了，聊天都没动。看看 ST 的后台报了什么，再试一次');
    return list.map(x => x.file_name);
}

/** ST 里一段聊天的原件。用导出接口：读不出来它会报错，/api/chats/get 会装成空的。 */
async function readStChat(avatar, file) {
    const r = await postJson('/api/chats/export', {
        is_group: false, avatar_url: avatar, file, exportfilename: file, format: 'jsonl',
    });
    if (typeof r?.result !== 'string') throw new Error(`ST 读不出这段聊天：${file}`);
    return r.result;
}

// ---------- 存档 ----------

/** 从 ST 里收齐现在这个 TA：卡和全部聊天原件。 */
async function collectCharacter() {
    const id = currentCharacter();
    if (id === null) {
        toastr.warning('先打开一个角色的聊天（群聊这一版还不支持）', '记忆盒子');
        return null;
    }
    const c = ctx();
    await c.saveChat?.();
    const charId = await ensureCharId(id);
    const ch = c.characters[id];
    const avatar = ch.avatar;

    say('正在收拾 TA 的东西…');
    const card = await (await post('/api/characters/export', { format: 'png', avatar_url: avatar })).blob();
    const chats = [];
    for (const file of await listStChats(avatar)) {
        chats.push({ file, raw: await readStChat(avatar, file) });
    }
    return { charId, name: ch.name, avatar, activeChat: ch.chat, card, chats };
}

function reportText(report) {
    let msg = `${report.chats} 段聊天，共 ${report.messages} 条消息`;
    if (report.unchanged) msg += `（${report.unchanged} 段没变，没重写）`;
    return msg;
}

async function onSave() {
    const root = await ensureFolder();
    if (!root) return;
    const character = await collectCharacter();
    if (!character) return;

    say('正在存进记忆盒子…');
    const report = await saveCharacter(root, character);
    await refreshCharacters();

    const msg = `TA 记住了今天：${reportText(report)}`;
    say(msg);
    toastr.success(msg, '记忆盒子');
    if (report.kept.length) {
        const lost = report.kept.reduce((s, k) => s + k.lost, 0);
        toastr.warning(`酒馆里有 ${report.kept.length} 段聊天删了或改了以前存过的话（${lost} 条），旧版本已经留在记忆盒子的 chats/_old 里`, '记忆盒子', { timeOut: 10000 });
    }
}

function safeFileName(s) {
    return String(s).replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim() || 'TA';
}

function stampForFile(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 下载存档文件：在内存里搭一个记忆盒子，打成 zip。 */
async function onDownload() {
    const character = await collectCharacter();
    if (!character) return;

    say('正在打包…');
    const mem = new MemDir('');
    const report = await saveCharacter(mem, character);

    // 摘要一起带上：浏览器里存的，加上记忆盒子文件夹里的（如果连着）
    const summaries = await idbSummaries(character.charId);
    const folder = await connectedFolder();
    for (const { file } of character.chats) {
        const s = newer(folder && await readSummary(folder, character.charId, file), summaries[file]);
        if (s) await writeSummary(mem, character.charId, file, s);
    }

    const zip = await zipDir(mem);
    const name = `${safeFileName(character.name)}-存档-${stampForFile()}.memory-box.zip`;
    downloadBlob(zip, name);

    const msg = `存档文件已下载：${name}（${(zip.size / 1048576).toFixed(2)}MB，${reportText(report)}）`;
    say(msg);
    toastr.success(msg, '记忆盒子');
}

// ---------- 整理摘要 ----------

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function onSummarize() {
    const id = currentCharacter();
    if (id === null) return toastr.warning('先打开一个角色的聊天（群聊这一版还不支持）', '记忆盒子');
    const c = ctx();
    const chatId = c.getCurrentChatId();
    if (!chatId) return toastr.warning('先打开一段聊天', '记忆盒子');

    const charId = await ensureCharId(id);
    const ch = c.characters[id];
    const file = `${chatId}.jsonl`;
    const messages = c.chat;
    const prev = (await getSummary(charId, file)) ?? { text: '', covered: 0 };
    let covered = summaryStart(messages, prev);
    const chunks = chunkMessages(messages, covered, CHUNK_CHARS);

    if (!chunks.length) {
        toastr.info('这段聊天没有新内容要整理', '记忆盒子');
        if (prev.text) await showSummary(ch.name, prev.text);
        return;
    }

    if (chunks.length > 3) {
        const ok = await c.callGenericPopup(
            `要整理 ${messages.length - covered} 条消息，会分 ${chunks.length} 次调用你现在用的模型。继续吗？`,
            c.POPUP_TYPE.CONFIRM,
        );
        if (ok !== 1) return;
    }

    let text = prev.text ?? '';
    let where = '';
    for (let i = 0; i < chunks.length; i++) {
        say(`正在整理摘要 ${i + 1}/${chunks.length}…`);
        const { systemPrompt, prompt } = buildSummaryPrompt(text, chunks[i].text, ch.name, c.name1);
        let out = '';
        let why = '模型没有返回内容';
        try {
            out = cleanReply(await c.generateRaw({ systemPrompt, prompt, responseLength: 2048 }));
        } catch (e) {
            console.warn('[记忆盒子] 整理摘要时模型出错', e);
            if (e?.message !== 'No message generated') why = `模型出错了（${e?.message ?? e}）`; // 这句是 ST 说"空回答"
        }
        if (!out) {
            const msg = `${why}。先停在这里，已经整理到第 ${covered} 条，下次点"整理摘要"会接着整理`;
            say(msg);
            toastr.warning(msg, '记忆盒子', { timeOut: 10000 });
            return;
        }
        text = out;
        covered = chunks[i].to;
        // 每段整理完就存一次，中途断了也不白做
        where = await putSummary(charId, file, {
            chat_file: file,
            text,
            covered,
            total: messages.length,
            updated_at: new Date().toISOString(),
        });
    }

    say(`摘要已存进${where}，整理到第 ${covered} 条`);
    if (text) await showSummary(ch.name, text);
}

async function showSummary(name, text) {
    const c = ctx();
    await c.callGenericPopup(
        `<h3>${escapeHtml(name)} 的摘要</h3><div class="memory-box-summary">${escapeHtml(text)}</div>`,
        c.POPUP_TYPE.TEXT,
        '',
        { wide: true, allowVerticalScrolling: true },
    );
}

// ---------- 唤醒 ----------

/** 从一个记忆盒子（文件夹，或者存档文件解出来的内存记忆盒子）里把 TA 放回这家酒馆。 */
async function wakeFrom(root, charId) {
    say('正在叫醒 TA…');
    const character = await loadCharacter(root, charId);
    const c = ctx();
    await c.saveChat?.();

    // 1. 这家酒馆里有 TA 就用现成的，没有就把卡导进来
    let avatar = await findAvatar(charId, { name: character.manifest.name });
    if (!avatar && c.extensionSettings[MODULE]?.map?.[charId]) {
        // 记得有 TA，列表里却没有：也可能是上次唤醒到一半断了，卡已经导进来、列表还是旧的。重新读一遍再看
        await c.getCharacters();
        avatar = await findAvatar(charId, { name: character.manifest.name });
    }
    if (!avatar) {
        if (!character.card) throw new Error('记忆盒子里没有这个 TA 的角色卡（card.png）');
        const fd = new FormData();
        fd.append('avatar', new File([character.card], 'card.png', { type: 'image/png' }));
        fd.append('file_type', 'png');
        fd.append('user_name', c.name1);
        const res = await request('/api/characters/import', {
            method: 'POST',
            headers: c.getRequestHeaders({ omitContentType: true }),
            body: fd,
        });
        const data = res.ok ? await res.json() : { error: true };
        if (data.error || !data.file_name) throw new Error('角色卡导入失败');
        avatar = `${data.file_name}.png`;
    }
    rememberAvatar(charId, avatar); // 马上记住，后面断了再来一次，不会多导一张

    // 2. 聊天：记忆盒子里的更完整才写，酒馆里的不会被改短，也不会丢掉存档里没有的话
    const stFiles = new Set(await listStChats(avatar));
    let written = 0;
    let skipped = 0;
    let withSummary = 0;
    const differ = [];
    const summaries = { ...character.summaries };
    for (const { file, raw } of character.chats) {
        const base = file.replace(/\.jsonl$/, '');
        const arr = parseJsonl(raw);
        if (stFiles.has(file)) {
            const theirs = await readStChat(avatar, file);
            const theirCount = countMessages(theirs);
            const theirMessages = parseJsonl(theirs).slice(1);
            const longer = theirCount >= countMessages(raw);
            if (longer || (theirCount && countLost(theirMessages, arr.slice(1)))) {
                if (longer) skipped++;
                else differ.push(base);
                if (!summaryFits(summaries[file], arr.slice(1), theirMessages)) delete summaries[file];
                continue;
            }
        }
        if (putSummaryIntoChat(arr, character.summaries[file]?.text)) withSummary++;
        await post('/api/chats/save', { avatar_url: avatar, file_name: base, chat: arr, force: true });
        written++;
    }

    await keepSummaries(charId, summaries).catch(e => console.warn('[记忆盒子] 摘要没能记进浏览器', e));

    // 3. 打开 TA 上次在聊的那一段
    const active = character.manifest.active_chat;
    if (active && character.chats.some(x => x.file === `${active}.jsonl`)) {
        await post('/api/characters/merge-attributes', { avatar, chat: active });
    }

    const wasOpen = currentCharacter() !== null && ctx().characters[currentCharacter()]?.avatar === avatar;
    await c.getCharacters();
    const index = ctx().characters.findIndex(x => x.avatar === avatar);
    if (wasOpen) {
        // TA 正开着：重新读一遍聊天，免得 ST 拿内存里的旧版本把刚放回去的覆盖掉
        await ctx().reloadCurrentChat();
    } else if (index >= 0) {
        await ctx().selectCharacterById(index);
    }

    let msg = `TA 醒了：放回 ${written} 段聊天`;
    if (skipped) msg += `，${skipped} 段酒馆里已经是最全的`;
    if (withSummary) msg += `，${withSummary} 段带上了摘要`;
    toastr.success(msg, '记忆盒子');
    if (differ.length) {
        const kept = `有 ${differ.length} 段没动，因为酒馆里有存档里没有的话：${differ.join('、')}。想换成存档里的，先在酒馆里删掉这段，再唤醒一次`;
        toastr.warning(kept, '记忆盒子', { timeOut: 10000 });
        msg += `。${kept}`;
    }
    if (character.missing.length) {
        const lost = `有 ${character.missing.length} 段聊天在存档里只剩名字，文件不见了，没法放回来：${character.missing.join('、')}`;
        toastr.warning(lost, '记忆盒子', { timeOut: 10000 });
        msg += `。${lost}`;
    }
    say(msg);
}

async function onWake() {
    const charId = String($('#memory_box_select').val() || '');
    if (!charId && !rootDir) return toastr.warning('先连接记忆盒子，再选一个 TA', '记忆盒子');
    const root = await ensureFolder();
    if (!root) return;
    if (!charId) return toastr.info('记忆盒子连上了。选好 TA，再点一次"唤醒"', '记忆盒子');
    await wakeFrom(root, charId);
}

/** 从文件唤醒：选一个存档文件（zip），解到内存里，再唤醒。 */
async function onWakeFile(file) {
    if (!file) return;
    say(`正在打开 ${file.name}…`);
    const root = await findBoxRoot(await unzipToDir(file));
    const characters = await listCharacters(root);
    if (!characters.length) throw new Error('这个文件里没有 TA。要选"下载存档文件"下载的那个 .zip');

    let pick = characters[0];
    if (characters.length > 1) {
        const c = ctx();
        const list = characters.map((s, i) => `${i + 1}. ${escapeHtml(s.name)}（${s.chats} 段，${s.messages} 条）`).join('<br>');
        const answer = await c.callGenericPopup(`这个文件里有 ${characters.length} 个 TA，要唤醒第几个？<br><br>${list}`, c.POPUP_TYPE.INPUT, '1');
        if (answer === null || answer === false || answer === '') return;
        pick = characters[Number(answer) - 1];
        if (!pick) throw new Error('没有这个编号');
    }
    await wakeFrom(root, pick.character_id);
}

// ---------- 面板 ----------

function say(text) {
    $('#memory_box_msg').text(text);
}

async function refreshCharacters() {
    const select = $('#memory_box_select');
    select.empty();
    if (!rootDir) {
        $('#memory_box_status').text('记忆盒子：没连接');
        return;
    }
    $('#memory_box_status').text(`记忆盒子：${rootDir.name}`);
    let characters = [];
    try {
        if (!await hasPermission(rootDir, false)) {
            // 重开浏览器以后，要点一下按钮，浏览器才肯问权限
            select.append($('<option>').val('').text('（点"唤醒"，允许读写后就能看到）'));
            return;
        }
        characters = await listCharacters(rootDir);
    } catch (e) {
        console.warn('[记忆盒子] 读不出记忆盒子里的 TA', e);
    }
    if (!characters.length) {
        select.append($('<option>').val('').text('（记忆盒子里还没有 TA）'));
        return;
    }
    for (const s of characters) {
        const when = s.saved_at ? s.saved_at.slice(0, 16).replace('T', ' ') : '';
        select.append($('<option>').val(s.character_id).text(`${s.name}：${s.chats} 段，${s.messages} 条，${when}`));
    }
}

function refreshCurrent() {
    const id = currentCharacter();
    $('#memory_box_current').text(id === null ? '（没打开角色）' : ctx().characters[id].name);
}

function guard(fn) {
    return async (...args) => {
        if (running) return;
        running = true;
        $('.memory-box-panel .menu_button').addClass('disabled');
        try {
            await fn(...args);
        } catch (e) {
            console.error('[记忆盒子]', e);
            say(`出错了：${e?.message ?? e}`);
            toastr.error(String(e?.message ?? e), '记忆盒子出错了');
        } finally {
            running = false;
            $('.memory-box-panel .menu_button').removeClass('disabled');
        }
    };
}

const PANEL = `
<div class="memory-box-panel">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>记忆盒子（本地模拟）</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="memory-box-row memory-box-folder-only"><span id="memory_box_status">记忆盒子：没连接</span></div>
      <div class="memory-box-row memory-box-folder-only"><div id="memory_box_connect" class="menu_button">选择记忆盒子文件夹</div></div>
      <hr class="sysHR memory-box-folder-only">
      <div class="memory-box-row">现在的 TA：<b id="memory_box_current">（没打开角色）</b></div>
      <div class="memory-box-row">
        <div id="memory_box_save" class="menu_button memory-box-folder-only">存档</div>
        <div id="memory_box_download" class="menu_button">下载存档文件</div>
        <div id="memory_box_summarize" class="menu_button">整理摘要</div>
      </div>
      <hr class="sysHR">
      <div class="memory-box-row memory-box-folder-only">记忆盒子里的 TA：</div>
      <div class="memory-box-row memory-box-folder-only">
        <select id="memory_box_select" class="text_pole"></select>
        <div id="memory_box_wake" class="menu_button">唤醒</div>
      </div>
      <div class="memory-box-row">
        <div id="memory_box_wake_file" class="menu_button">从文件唤醒</div>
        <input id="memory_box_file" type="file" accept=".zip,application/zip" hidden>
      </div>
      <div class="memory-box-row memory-box-hint" id="memory_box_msg"></div>
    </div>
  </div>
</div>`;

jQuery(async () => {
    $('#extensions_settings2').append(PANEL);
    $('#memory_box_connect').on('click', guard(pickFolder));
    $('#memory_box_save').on('click', guard(onSave));
    $('#memory_box_download').on('click', guard(onDownload));
    $('#memory_box_summarize').on('click', guard(onSummarize));
    $('#memory_box_wake').on('click', guard(onWake));
    $('#memory_box_wake_file').on('click', () => { if (!running) $('#memory_box_file').trigger('click'); });
    $('#memory_box_file').on('change', guard(async function () {
        const input = /** @type {HTMLInputElement} */ (document.getElementById('memory_box_file'));
        const file = input.files?.[0];
        input.value = '';
        await onWakeFile(file);
    }));

    const problem = folderProblem();
    if (problem) {
        $('.memory-box-panel .memory-box-folder-only').hide();
        say(problem);
    } else {
        // 记住的文件夹：先显示出来，点按钮时再要权限
        rootDir = await idbGet(STORE_HANDLES, 'root');
        await refreshCharacters();
    }
    refreshCurrent();

    const { eventSource, event_types } = ctx();
    eventSource.on(event_types.CHAT_CHANGED, refreshCurrent);
});

// 用例：每一条都在全新的 ST 里走一遍，验收看服务端真正落盘的文件。
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipToDir, listCharacters, loadCharacter } from '../lib.js';
import { SUMMARY_MARK } from './fake-model.mjs';

// ---------- 看服务端的文件 ----------

/** 某个角色的全部聊天文件：{ 文件名: 原文 } */
async function chatsOnDisk(st, avatar) {
    const dir = path.join(st.chatsDir, avatar.replace(/\.png$/, ''));
    const out = {};
    for (const f of await fs.readdir(dir).catch(() => [])) {
        if (f.endsWith('.jsonl')) out[f] = await fs.readFile(path.join(dir, f), 'utf8');
    }
    return out;
}

const parse = raw => raw.split('\n').filter(Boolean).map(l => JSON.parse(l));

/** 两份聊天原文差在哪。除了"多了一条摘要"，其他都算不一样。 */
function diffChat(before, after) {
    if (before === after) return { same: true, onlySummary: true, text: '字节完全一样' };
    const a = parse(before);
    const b = parse(after);
    const diffs = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (JSON.stringify(a[i]) === JSON.stringify(b[i])) continue;
        const { memory, ...rest } = b[i]?.extra ?? {};
        const without = b[i] && { ...b[i], extra: rest };
        if (memory && a[i] && JSON.stringify(without) === JSON.stringify({ ...a[i], extra: a[i].extra ?? {} })) diffs.push({ line: i, what: '多了 extra.memory（摘要）', summary: true });
        else diffs.push({ line: i, what: `${JSON.stringify(a[i])?.slice(0, 200)} → ${JSON.stringify(b[i])?.slice(0, 200)}` });
    }
    const onlySummary = diffs.length === 1 && diffs[0].summary;
    return { same: false, onlySummary, text: diffs.map(d => `第 ${d.line} 行${d.what}`).join('；') || '内容一样，只是写法不同' };
}

/** 唤醒前后逐段比对。 */
function compareChats(t, before, after, { summaryIn = [] } = {}) {
    t.check('聊天一段不少', Object.keys(before).every(f => f in after), `${Object.keys(before).length} 段 → ${Object.keys(after).length} 段`);
    for (const [file, raw] of Object.entries(before)) {
        if (!(file in after)) continue;
        const d = diffChat(raw, after[file]);
        const want = summaryIn.includes(file);
        t.check(`${file}：${want ? '只多了摘要，别的一样' : '服务端文件字节一样'}`, want ? !d.same && d.onlySummary : d.same, `${parse(raw).length - 1} 条，${d.text}`);
    }
}

async function openZip(file) {
    const root = await unzipToDir(await fs.readFile(file));
    const [first] = await listCharacters(root);
    return { root, characters: await listCharacters(root), character: first && await loadCharacter(root, first.character_id) };
}

const MAIN_NAME = '小雪';

export const cases = [];
const add = (name, run) => cases.push({ name, run });

// ==================== 主路线：http 局域网地址，走存档文件 ====================

add('主路线：聊天→下载→整理摘要→再下载→删角色→从文件唤醒', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });

    const env = await ui.page.evaluate(() => ({ secure: isSecureContext, subtle: !!crypto.subtle, picker: typeof window.showDirectoryPicker }));
    t.check('页面处在非安全环境', !env.secure && !env.subtle && env.picker === 'undefined', JSON.stringify(env));
    t.check('面板说清楚为什么只能用存档文件', (await ui.message()).includes('不是 https'));

    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '你来啦。*合上书* "外面下雪了吗？"' });
    await ui.send('还没有，不过天气预报说晚上会下。');
    await ui.send('那我们说好，下雪那天在图书馆门口见 ❄️');
    await ui.newChat();
    await ui.send('第二段聊天，换个话题。');
    await ui.send('你最喜欢哪本书？');
    await ui.send('那我也去看。');
    const opened = await ui.now();
    const before = await chatsOnDisk(st, avatar);
    const file = `${opened.chat}.jsonl`;

    const first = await ui.download(t.dir);
    t.check('第一次下载成功', first.toasts.some(x => x.kind === 'success'), first.msg);

    const sum = await ui.summarize();
    t.check('整理出摘要', sum.shown?.startsWith(SUMMARY_MARK), sum.msg);
    t.check('摘要存在浏览器里', sum.msg.includes('浏览器里'));

    const second = await ui.download(t.dir);
    const zip = await openZip(second.file);
    const live = await chatsOnDisk(st, avatar);
    for (const [f, raw] of Object.entries(live)) {
        t.check(`存档文件里的 ${f} 和服务端一字不差`, zip.character.chats.find(x => x.file === f)?.raw === raw);
    }
    t.check('第二次下载带上了摘要', zip.character.summaries[file]?.text === sum.shown);
    t.check('存档没有改动服务端的聊天', JSON.stringify(before) === JSON.stringify(live));

    await ui.deleteCurrentCharacter();
    t.check('角色和聊天都删干净了', !await fs.stat(path.join(st.charactersDir, avatar)).catch(() => null) && !Object.keys(await chatsOnDisk(st, avatar)).length);

    const wake = await ui.wakeFile(second.file);
    t.check('唤醒成功', wake.toasts.some(x => x.kind === 'success'), wake.msg);
    const now = await ui.now();
    t.check('卡回来了', now.name === MAIN_NAME && !!await fs.stat(path.join(st.charactersDir, now.avatar)).catch(() => null), now.avatar);
    t.check('打开的是上次聊的那段', now.chat === opened.chat, now.chat);
    t.check('屏幕上逐条消息一样', JSON.stringify(now.texts) === JSON.stringify(opened.texts), `${now.messages} 条`);
    t.check('ST 自带"总结"扩展里看得到摘要', await ui.stSummary() === sum.shown);
    compareChats(t, before, await chatsOnDisk(st, now.avatar), { summaryIn: [file] });

    // 放回来以后还能接着聊
    await ui.send('我回来了。');
    const later = await ui.now();
    t.check('唤醒后能接着聊', later.messages === now.messages + 2);
    t.check('接着聊时，摘要真的发给了模型', model.state.requests.at(-1).text.includes(SUMMARY_MARK));
    t.check('插件没有报错', !ui.errors.length, ui.errors.join(' | '));
});

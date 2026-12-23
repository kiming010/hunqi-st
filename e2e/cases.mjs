// 用例：每一条都在全新的 ST 里走一遍，验收看服务端真正落盘的文件。
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { MemDir, zipDir, unzipToDir, listCharacters, loadCharacter, crc32 } from '../lib.js';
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

// ---------- 卡 ----------

/** 编一张小图：上半截一种颜色，下半截另一种。 */
function makePng(w = 60, h = 90) {
    const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const out = Buffer.alloc(8 + body.length);
        out.writeUInt32BE(data.length, 0);
        body.copy(out, 4);
        out.writeUInt32BE(crc32(body), 4 + body.length);
        return out;
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(w, 0);
    head.writeUInt32BE(h, 4);
    head.set([8, 2, 0, 0, 0], 8);
    const rows = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from(y < h / 2 ? [200, 220, 255] : [40, 60, 120]))])));
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** 从 PNG 里读出角色卡内容。 */
function readCard(png) {
    const found = {};
    for (let p = 8; p < png.length;) {
        const len = png.readUInt32BE(p);
        if (png.toString('latin1', p + 4, p + 8) === 'tEXt') {
            const data = png.subarray(p + 8, p + 8 + len);
            const zero = data.indexOf(0);
            found[data.toString('latin1', 0, zero).toLowerCase()] = data.toString('latin1', zero + 1);
        }
        p += 12 + len;
    }
    return JSON.parse(Buffer.from(found.ccv3 ?? found.chara, 'base64').toString('utf8'));
}

/** 两张卡有哪些字段不一样。 */
function diffCard(a, b, at = '') {
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return [`${at}：${JSON.stringify(a)?.slice(0, 80)} → ${JSON.stringify(b)?.slice(0, 80)}`];
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => diffCard(a[k], b[k], at ? `${at}.${k}` : k));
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

    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '你来啦。*合上书* "外面下雪了吗？"', png: makePng() });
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

    const cardFile = path.join(st.charactersDir, avatar);
    const cardBefore = readCard(await fs.readFile(cardFile));
    const pixels = f => ui.page.evaluate(async b64 => {
        const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
        const cv = new OffscreenCanvas(img.width, img.height);
        cv.getContext('2d').drawImage(img, 0, 0);
        return `${img.width}x${img.height} ${cv.getContext('2d').getImageData(0, 0, img.width, img.height).data.reduce((h, x) => (h * 31 + x) >>> 0, 7)}`;
    }, f.toString('base64'));
    const pixelsBefore = await pixels(await fs.readFile(cardFile));
    await ui.deleteCurrentCharacter();
    t.check('角色和聊天都删干净了', !await fs.stat(path.join(st.charactersDir, avatar)).catch(() => null) && !Object.keys(await chatsOnDisk(st, avatar)).length);

    const wake = await ui.wakeFile(second.file);
    t.check('唤醒成功', wake.toasts.some(x => x.kind === 'success'), wake.msg);
    const now = await ui.now();
    t.check('卡回来了', now.name === MAIN_NAME && !!await fs.stat(path.join(st.charactersDir, now.avatar)).catch(() => null), now.avatar);
    const cardAfterRaw = await fs.readFile(path.join(st.charactersDir, now.avatar));
    const cardDiff = diffCard(cardBefore, readCard(cardAfterRaw));
    t.check('卡的内容一样（ST 导入时自己重写的创建时间不算）', cardDiff.every(d => d.startsWith('create_date')), cardDiff.join('；') || '一字不差');
    t.check('卡面图片每个像素都一样', await pixels(cardAfterRaw) === pixelsBefore, pixelsBefore);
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

// ==================== 难一点的情况 ====================

add('多段聊天：swipe、只有开场白、ST 自己写过摘要', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });
    const avatar = await ui.createCharacter({ name: '阿哲', first: '"又是你。"' });

    // 第一段：最后一条划了两次，停在中间那个回答上
    const swiped = await ui.ctx(c => c.getCurrentChatId());
    await ui.send('换个说法呢？');
    await ui.swipe();
    await ui.swipe();
    await ui.page.locator('#chat .last_mes .swipe_left').click();
    await ui.page.waitForFunction(() => SillyTavern.getContext().chat.at(-1).swipe_id === 1);
    await ui.page.waitForTimeout(1500);
    // 第二段：只有开场白
    const greeting = await ui.newChat();
    // 第三段：ST 自己的摘要
    const own = await ui.newChat();
    await ui.send('这一段由 ST 自己记。');
    await ui.send('再说一句。');
    await ui.writeStSummary('ST 自己写的摘要，不许动。');
    // 三段都用记忆盒子整理一遍，最后停在划过的那段
    await ui.summarize();
    await ui.openChat(greeting);
    await ui.summarize();
    await ui.openChat(swiped);
    await ui.summarize();
    const opened = await ui.now();
    const before = await chatsOnDisk(st, avatar);
    t.check('准备好了：三段', Object.keys(before).length === 3);
    t.check('准备好了：第一段最后一条有 3 个 swipe', parse(before[`${swiped}.jsonl`]).at(-1).swipes?.length === 3);
    t.check('准备好了：第三段有 ST 自己的摘要', before[`${own}.jsonl`].includes('不许动'));

    const { file } = await ui.download(t.dir);
    await ui.deleteCurrentCharacter();
    const wake = await ui.wakeFile(file);
    t.note(wake.msg);
    const now = await ui.now();
    t.check('打开的是上次聊的那段', now.chat === opened.chat, now.chat);
    const after = await chatsOnDisk(st, now.avatar);
    compareChats(t, before, after, { summaryIn: [`${swiped}.jsonl`] });
    t.check('swipe 停在原来那个回答上', now.texts.at(-1) === opened.texts.at(-1));
    await ui.openChat(own);
    t.check('ST 自己的摘要没被动过', await ui.stSummary() === 'ST 自己写的摘要，不许动。');
    t.check('插件没有报错', !ui.errors.length, ui.errors.join(' | '));
});

/** 编一段很长的聊天，直接放进服务端（一句句点太慢）。 */
function longChat(n) {
    const lines = [JSON.stringify({ chat_metadata: { integrity: '00000000-0000-4000-8000-000000000000' }, user_name: 'unused', character_name: 'unused' })];
    for (let i = 0; i < n; i++) {
        const user = i % 2 === 1;
        lines.push(JSON.stringify({
            name: user ? '旅人' : '小雪', is_user: user, is_system: false,
            send_date: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
            mes: `第 ${i} 句。${user ? '我说' : '她说'}：「雪下得很大」\n🌨️ "quoted" \\ 反斜杠 \u2028 ${'字'.repeat(i % 40)}`,
            extra: {},
        }));
    }
    return lines.join('\n');
}

add('长聊天：2500 条', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    const name = '小雪 - 很长的一段';
    await fs.writeFile(path.join(st.chatsDir, '小雪', `${name}.jsonl`), longChat(2501));
    await ui.openChat(name);
    await ui.send('最后一句，真的点按钮发的。');
    const before = await chatsOnDisk(st, avatar);
    const n = parse(before[`${name}.jsonl`]).length - 1;
    t.check('准备好了', n === 2503, `${n} 条`);

    let began = Date.now();
    const sum = await ui.summarize();
    t.check('分好几次整理完', sum.msg.includes(`第 ${n} 条`), `${model.state.summaries} 次调用，${Date.now() - began} 毫秒，${sum.msg}`);
    const asked = model.state.requests.filter(r => r.isSummary).map(r => r.text).join('\n');
    const lost = Array.from({ length: 2501 }, (_, i) => i).filter(i => !asked.includes(`第 ${i} 句。`));
    t.check('每一句都送去整理了，没有漏', !lost.length, lost.slice(0, 5).join(','));

    began = Date.now();
    const { file, msg } = await ui.download(t.dir);
    t.note(`下载用了 ${Date.now() - began} 毫秒：${msg}`);
    await ui.deleteCurrentCharacter();
    began = Date.now();
    await ui.wakeFile(file);
    t.note(`唤醒用了 ${Date.now() - began} 毫秒`);
    const now = await ui.now();
    t.check('条数一样', now.messages === n, `${now.messages} 条`);
    t.check('打开的是那段长的', now.chat === name);
    compareChats(t, before, await chatsOnDisk(st, now.avatar), { summaryIn: [`${name}.jsonl`] });
    t.check('ST"总结"里有摘要', await ui.stSummary() === sum.shown);
    t.check('插件没有报错', !ui.errors.length, ui.errors.join(' | '));
});

add('特殊名字：中文、表情、标点', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });
    const name = 'Re:小雪🌸 "雪·の·娘" 100% #1 & <3 / 甲?';
    const avatar = await ui.createCharacter({ name, first: '名字很怪吧。' });
    await ui.send('不怪。');
    const renamed = await ui.renameChat(await ui.ctx(c => c.getCurrentChatId()), '第①段 🌙【雪夜】 #2 100% & \'引号\' ~终~');
    t.note(`聊天名：${renamed}`);
    await ui.send('改过名字以后再说一句。');
    const sum = await ui.summarize();
    const cardName = await ui.ctx(c => c.characters[c.characterId].data.name);
    t.note(`想叫 ${name}，ST 新建时自己改成了 ${cardName}`);
    const before = await chatsOnDisk(st, avatar);
    const { file, name: zipName } = await ui.download(t.dir);
    t.check('存档文件名里有 TA 的名字', zipName.startsWith('Re小雪🌸') && zipName.endsWith('.memory-box.zip'), zipName);
    await ui.deleteCurrentCharacter();
    const wake = await ui.wakeFile(file);
    t.note(wake.msg);
    const now = await ui.now();
    t.check('打开的是改过名的那段', now.chat === renamed, now.chat);
    compareChats(t, before, await chatsOnDisk(st, now.avatar), { summaryIn: [`${renamed}.jsonl`] });
    const back = await ui.ctx(c => c.characters[c.characterId].data.name);
    t.check('卡里的名字一字不差', back === cardName, back);
    t.check('ST"总结"里有摘要', await ui.stSummary() === sum.shown);
    t.check('插件没有报错', !ui.errors.length, ui.errors.join(' | '));
});

add('两张同名卡：各回各的聊天', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });
    const a = await ui.createCharacter({ name: MAIN_NAME, first: '我是第一个小雪。', description: '甲' });
    await ui.send('你好，甲。');
    const chatsA = await chatsOnDisk(st, a);
    const zipA = (await ui.download(t.dir)).file;
    const b = await ui.createCharacter({ name: MAIN_NAME, first: '我是第二个小雪。', description: '乙' });
    await ui.send('你好，乙。');
    const chatsB = await chatsOnDisk(st, b);
    const zipB = (await ui.download(t.dir)).file;
    t.note(`${a} 和 ${b}`);

    await ui.deleteCurrentCharacter();
    await ui.openCharacter(a);
    await ui.deleteCurrentCharacter();

    // 倒过来唤醒：先乙后甲。乙会占用甲原来的文件名
    await ui.wakeFile(zipB);
    const nowB = await ui.now();
    t.check('乙回来了', await ui.ctx(c => c.characters[c.characterId].description) === '乙', nowB.avatar);
    compareChats(t, chatsB, await chatsOnDisk(st, nowB.avatar));
    const wakeA = await ui.wakeFile(zipA);
    const nowA = await ui.now();
    t.note(wakeA.msg);
    t.check('甲回来了，是另一张卡', nowA.avatar !== nowB.avatar && await ui.ctx(c => c.characters[c.characterId].description) === '甲', nowA.avatar);
    compareChats(t, chatsA, await chatsOnDisk(st, nowA.avatar));
    t.check('乙那边没有混进甲的聊天', Object.keys(await chatsOnDisk(st, nowB.avatar)).length === 1);
});

add('同名的另一个人：不能把聊天倒进别人那里', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const old = await ui.createCharacter({ name: MAIN_NAME, first: '我是原来的小雪。', description: '原来的' });
    await ui.send('记住我。');
    const before = await chatsOnDisk(st, old);
    const { file } = await ui.download(t.dir);
    await ui.deleteCurrentCharacter();
    const other = await ui.createCharacter({ name: MAIN_NAME, first: '我是新来的小雪。', description: '新来的' });
    t.note(`新来的也叫 ${other}`);
    const otherBefore = await chatsOnDisk(st, other);
    const wake = await ui.wakeFile(file);
    t.note(wake.msg);
    const now = await ui.now();
    t.check('原来的小雪回来了', await ui.ctx(c => c.characters[c.characterId].description) === '原来的', now.avatar);
    const otherAfter = await chatsOnDisk(st, other);
    const [f] = Object.keys(otherBefore);
    t.check('新来的小雪没有多出聊天', Object.keys(otherAfter).join() === f);
    // 这段正开着，唤醒前会先让 ST 存一次；ST 会往里补自己的字段（作者注释、swipe），所以只比原话
    const words = raw => JSON.stringify(parse(raw).slice(1).map(m => m.mes));
    t.check('新来的小雪的原话没被动', words(otherAfter[f]) === words(otherBefore[f]));
    compareChats(t, before, await chatsOnDisk(st, now.avatar));
});

add('复制出来的卡：不能和原来的那张共用一个 ID', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const a = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('这是原来那张的聊天。');
    await ui.send('聊了不少。');
    const chatsA = await chatsOnDisk(st, a);
    const zipA = (await ui.download(t.dir)).file;
    const b = await ui.duplicateCharacter();
    await ui.openCharacter(b);
    await ui.send('这是复制出来那张的聊天。');
    const zipB = (await ui.download(t.dir)).file;
    t.note(`${a} 和 ${b}`);
    const idA = (await openZip(zipA)).characters[0].character_id;
    const idB = (await openZip(zipB)).characters[0].character_id;
    t.check('两张卡的 ID 不一样', idA !== idB);
    await ui.openCharacter(a);
    const again = (await openZip((await ui.download(t.dir)).file)).characters[0].character_id;
    t.check('原来那张的 ID 没变', again === idA);

    // 只删原来那张，再唤醒：不能倒进复制出来的那张里
    await ui.deleteCurrentCharacter();
    const chatsB = await chatsOnDisk(st, b);
    await ui.wakeFile(zipA);
    const now = await ui.now();
    t.check('原来那张自己回来了', now.avatar !== b, now.avatar);
    compareChats(t, chatsA, await chatsOnDisk(st, now.avatar));
    t.check('复制出来的那张没被动', JSON.stringify(await chatsOnDisk(st, b)) === JSON.stringify(chatsB));
});

add('唤醒两次、酒馆里更长、酒馆里删了几条、TA 正开着', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    const one = await ui.ctx(c => c.getCurrentChatId());
    await ui.send('第一段，一。');
    await ui.send('第一段，二。');
    const two = await ui.newChat();
    await ui.send('第二段，一。');
    const saved = await chatsOnDisk(st, avatar);
    const { file } = await ui.download(t.dir);

    // 存完又聊了几句：酒馆里更长
    await ui.send('存完以后又说的。');
    const longer = await chatsOnDisk(st, avatar);
    const w1 = await ui.wakeFile(file);
    t.check('酒馆里更长：一个字节没动', JSON.stringify(await chatsOnDisk(st, avatar)) === JSON.stringify(longer), w1.msg);
    t.check('没有多出一张卡', (await ui.ctx(c => c.characters.filter(x => x.name === '小雪').length)) === 1);

    // 正开着第一段，删掉几条，再唤醒：应该补回来，屏幕上也要跟着变
    await ui.openChat(one);
    await ui.deleteMessagesFrom(2);
    t.check('准备好了：第一段只剩 2 条', parse((await chatsOnDisk(st, avatar))[`${one}.jsonl`]).length === 3);
    const w2 = await ui.wakeFile(file);
    t.note(w2.msg);
    let now = await ui.now();
    t.check('打开的是存档时在聊的那段', now.chat === two, now.chat);
    let disk = await chatsOnDisk(st, avatar);
    t.check('第一段补回来了', disk[`${one}.jsonl`] === saved[`${one}.jsonl`], diffChat(saved[`${one}.jsonl`], disk[`${one}.jsonl`]).text);
    t.check('第二段还是酒馆里更长的那份', disk[`${two}.jsonl`] === longer[`${two}.jsonl`]);
    await ui.openChat(one);
    await ui.page.waitForTimeout(1500);
    disk = await chatsOnDisk(st, avatar);
    t.check('点开第一段以后，内容还在', disk[`${one}.jsonl`] === saved[`${one}.jsonl`]);

    // 正开着的就是被删短的那段
    await ui.openChat(two);
    await ui.deleteMessagesFrom(1);
    await ui.wakeFile(file);
    now = await ui.now();
    t.check('正开着的那段也补回来了，屏幕上看得到', now.chat === two && now.messages === 3, `${now.messages} 条`);
    await ui.send('接着聊。');
    t.check('接着聊不会把补回来的冲掉', parse((await chatsOnDisk(st, avatar))[`${two}.jsonl`]).length - 1 === 5);

    // 同一个存档删掉以后唤醒两次
    await ui.deleteCurrentCharacter();
    await ui.wakeFile(file);
    const first = await chatsOnDisk(st, (await ui.now()).avatar);
    const w3 = await ui.wakeFile(file);
    t.check('第二次唤醒什么都没改', JSON.stringify(await chatsOnDisk(st, (await ui.now()).avatar)) === JSON.stringify(first), w3.msg);
    t.check('也没有多出一张卡', (await ui.ctx(c => c.characters.filter(x => x.name === '小雪').length)) === 1);
    compareChats(t, saved, first);
    t.check('插件没有报错', !ui.errors.length, ui.errors.join(' | '));
});

add('坏掉的 zip：说人话，不留半个角色', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    for (let i = 0; i < 4; i++) await ui.send(`第 ${i} 句。`);
    const { file } = await ui.download(t.dir);
    await ui.deleteCurrentCharacter();
    const good = await fs.readFile(file);
    const flip = Buffer.from(good);
    for (let i = 0; i < 40; i++) flip[good.indexOf('jsonl') + 200 + i] ^= 0xff;
    const badDir = Buffer.from(good);
    badDir[good.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 2] = 0;
    const badOffset = Buffer.from(good);
    badOffset.writeUInt32LE(0xfffffff0, good.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    const bads = {
        '下载到一半': good.subarray(0, good.length >> 1),
        '少了开头一截': good.subarray(500),
        '中间坏了几十个字节': flip,
        '目录坏了': badDir,
        '目录位置指到文件外面': badOffset,
        '空文件': Buffer.alloc(0),
        '其实是张图片': Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2000, 7)]),
        '空的 zip': Buffer.concat([Buffer.from([0x50, 0x4b, 5, 6]), Buffer.alloc(18)]),
    };
    for (const [what, bytes] of Object.entries(bads)) {
        const f = path.join(t.dir, `坏-${what}.zip`);
        await fs.writeFile(f, bytes);
        const r = await ui.wakeFile(f);
        t.check(`${what}：报错，而且是中文的`, r.toasts.length === 1 && r.toasts[0].kind === 'error' && /zip|TA/.test(r.msg) && !/[a-z]{4,} [a-z]{2,} [a-z]{2,}/i.test(r.msg), r.msg);
    }
    t.check('没有留下半个角色', !(await ui.ctx(c => c.characters.some(x => x.name === '小雪'))) && !await fs.stat(path.join(st.charactersDir, '小雪.png')).catch(() => null));
    const ok = await ui.wakeFile(file);
    t.check('报错以后，好的存档还能唤醒', ok.toasts.some(x => x.kind === 'success'), ok.msg);
});

add('几个 TA 打在一个 zip 里：挑一个唤醒，文件不全要说', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const box = new MemDir('');
    const before = {};
    for (const name of ['小雪', '阿哲']) {
        const avatar = await ui.createCharacter({ name, first: `我是${name}。` });
        await ui.send('你好。');
        before[name] = await chatsOnDisk(st, avatar);
        // 把两个存档并成一个，像一个装着好几个人的记忆盒子
        const one = await unzipToDir(await fs.readFile((await ui.download(t.dir)).file));
        const from = await one.getDirectoryHandle('characters');
        for (const [id, dir] of from.dirs) (await box.getDirectoryHandle('characters', { create: true })).dirs.set(id, dir);
        await ui.deleteCurrentCharacter();
    }
    const f = path.join(t.dir, '两个人.zip');
    await fs.writeFile(f, Buffer.from(await (await zipDir(box)).arrayBuffer()));
    const names = (await listCharacters(box)).map(c => c.name); // 面板里也是这个顺序
    const pick = names.indexOf('小雪') + 1;
    const wake = await ui.wakeFile(f, { choose: pick });
    const now = await ui.now();
    t.check('醒来的是挑的那个', now.name === '小雪', wake.msg);
    compareChats(t, before['小雪'], await chatsOnDisk(st, now.avatar));
    t.check('没挑的那个没进来', !(await ui.ctx(c => c.characters.some(x => x.name === '阿哲'))));

    // 阿哲的聊天文件丢了：要说出来，不能只说"醒了"
    for (const dir of (await box.getDirectoryHandle('characters')).dirs.values()) {
        if (JSON.parse(await (await (await dir.getFileHandle('character.json')).getFile()).text()).name === '阿哲') (await dir.getDirectoryHandle('chats')).files.clear();
    }
    await fs.writeFile(f, Buffer.from(await (await zipDir(box)).arrayBuffer()));
    const broken = await ui.wakeFile(f, { choose: names.indexOf('阿哲') + 1 });
    t.check('聊天文件丢了要说', broken.toasts.some(x => x.kind === 'warning' && x.msg.includes('没法放回来')), broken.msg);
});

add('用 Windows 重新打包的 zip：中文文件名不能认错', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('你好。');
    const before = await chatsOnDisk(st, avatar);
    const { file } = await ui.download(t.dir);
    await ui.deleteCurrentCharacter();
    const f = path.join(t.dir, 'windows.zip');
    await fs.writeFile(f, await repackAsWindows(await fs.readFile(file)));
    const wake = await ui.wakeFile(f);
    t.note(`${wake.toasts.map(x => x.kind).join(',')}：${wake.msg}`);
    const now = await ui.now();
    compareChats(t, before, now.avatar ? await chatsOnDisk(st, now.avatar) : {});
});

/** 把 zip 改成中文 Windows"发送到压缩文件夹"的样子：文件名用 GBK，不带 UTF-8 标记。内容原样。 */
async function repackAsWindows(bytes) {
    const gbk = new Map();
    const dec = new TextDecoder('gbk');
    for (let hi = 0x81; hi <= 0xfe; hi++) for (let lo = 0x40; lo <= 0xfe; lo++) {
        if (lo === 0x7f) continue;
        const ch = dec.decode(new Uint8Array([hi, lo]));
        if (ch.length === 1 && ch !== '\ufffd' && !gbk.has(ch)) gbk.set(ch, [hi, lo]);
    }
    const encode = s => Buffer.from([...s].flatMap(ch => ch.charCodeAt(0) < 128 ? [ch.charCodeAt(0)] : gbk.get(ch)));
    const body = [];
    const central = [];
    let offset = 0;
    let count = 0;
    let p = bytes.readUInt32LE(bytes.length - 22 + 16);
    while (bytes.readUInt32LE(p) === 0x02014b50) {
        const entry = Buffer.from(bytes.subarray(p, p + 46));
        const nameLen = entry.readUInt16LE(28);
        const name = encode(bytes.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
        const at = entry.readUInt32LE(42);
        const local = Buffer.from(bytes.subarray(at, at + 30));
        const data = bytes.subarray(at + 30 + nameLen, at + 30 + nameLen + entry.readUInt32LE(20));
        for (const [h, flag, len] of [[entry, 8, 28], [local, 6, 26]]) { h.writeUInt16LE(0, flag); h.writeUInt16LE(name.length, len); }
        entry.writeUInt32LE(offset, 42);
        body.push(local, name, data);
        central.push(entry, name);
        offset += 30 + name.length + data.length;
        count++;
        p += 46 + nameLen;
    }
    const end = Buffer.from(bytes.subarray(bytes.length - 22));
    end.writeUInt32LE(Buffer.concat(central).length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(count, 10);
    return Buffer.concat([...body, ...central, end]);
}

add('整理到一半：模型报错、断线、空回答，接着整理', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });
    await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    const name = '小雪 - 中等长度';
    await fs.writeFile(path.join(st.chatsDir, '小雪', `${name}.jsonl`), longChat(900));
    await ui.openChat(name);
    await ui.download(t.dir); // 让 ST 先存一次：它会往表头里补自己的几个字段，不算插件改的
    const all = await chatsOnDisk(st, '小雪.png');
    let seen = 0;
    for (const mode of ['error', 'cut', 'empty']) {
        model.state.summaryMode = n => n === seen + 2 ? mode : 'ok'; // 成功一次，再出错
        const r = await ui.summarize();
        seen = model.state.summaries;
        t.check(`${mode}：停下来，告诉用户`, r.toasts.some(x => x.kind === 'error' || x.kind === 'warning'), `${r.msg}｜${r.toasts.map(x => `${x.kind}:${x.msg}`).join('；')}`);
        t.check(`${mode}：说清楚停在哪、能接着整理`, r.msg.includes('会接着整理'), r.msg);
        t.check(`${mode}：按钮恢复可用`, !await ui.page.locator('.memory-box-panel .menu_button.disabled').count());
        const zip = await openZip((await ui.download(t.dir)).file);
        const s = zip.character.summaries[`${name}.jsonl`];
        t.check(`${mode}：之前整理好的没丢`, s?.covered > 0 && s.covered < 900, `整理到 ${s?.covered}`);
    }
    model.state.summaryMode = 'ok';
    const done = await ui.summarize();
    t.check('接着整理，能整理完', done.msg.includes('第 900 条'), done.msg);
    const asked = model.state.requests.filter(r => r.isSummary).map(r => r.text).join('\n');
    const lost = Array.from({ length: 900 }, (_, i) => i).filter(i => !asked.includes(`第 ${i} 句。`));
    t.check('中断过，但每一句都整理到了', !lost.length, lost.slice(0, 5).join(','));
    t.check('聊天原件没动', JSON.stringify(await chatsOnDisk(st, '小雪.png')) === JSON.stringify(all));
});

add('存到一半断网、唤醒到一半断网，再来一次', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    for (let i = 0; i < 3; i++) { await ui.send(`第 ${i} 段。`); if (i < 2) await ui.newChat(); }
    const before = await chatsOnDisk(st, avatar);

    // 存档时断网：导出第二段时断
    let hits = 0;
    await ui.page.route('**/api/chats/export', r => ++hits === 2 ? r.abort() : r.continue());
    let downloaded = false;
    ui.page.once('download', () => { downloaded = true; });
    const bad = await ui.press('memory_box_download');
    await ui.page.unroute('**/api/chats/export');
    t.check('存到一半断网：报错，不给半个存档', !downloaded && bad.toasts.some(x => x.kind === 'error'), bad.msg);
    t.check('报错是中文的，说清楚是连不上', bad.msg.includes('连不上酒馆'), bad.msg);
    const { file } = await ui.download(t.dir);
    t.check('再点一次就好了', (await openZip(file)).character.chats.length === 3);
    await ui.deleteCurrentCharacter();

    // 唤醒时断网：写回第二段时断
    hits = 0;
    await ui.page.route('**/api/chats/save', r => ++hits === 2 ? r.abort() : r.continue());
    const half = await ui.wakeFile(file);
    await ui.page.unroute('**/api/chats/save');
    t.check('唤醒到一半断网：报错', half.toasts.some(x => x.kind === 'error') && half.msg.includes('连不上酒馆'), half.msg);
    const again = await ui.wakeFile(file);
    t.check('再唤醒一次就好了', again.toasts.some(x => x.kind === 'success'), again.msg);
    const cards = (await fs.readdir(st.charactersDir)).filter(f => f.startsWith('小雪'));
    t.check('没有多出一张卡', cards.length === 1, cards.join('、'));
    compareChats(t, before, await chatsOnDisk(st, (await ui.now()).avatar));
});

add('ST 自己读不出聊天时：报错，不能当成"没有聊天"', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('存档里有的。');
    const { file } = await ui.download(t.dir);
    await ui.send('存完又说的。');
    const longer = await chatsOnDisk(st, avatar);
    // ST 读聊天列表出错时不报 500，而是照常返回 {error:true}
    for (const [url, answer] of [
        ['**/api/characters/chats', { json: { error: true } }],
        ['**/api/chats/export', { status: 500, json: { message: '读不出来' } }],
    ]) {
        await ui.page.route(url, r => r.fulfill(answer));
        const wake = await ui.wakeFile(file);
        await ui.page.unroute(url);
        t.check(`${url.slice(3)} 出错时唤醒：报错`, wake.toasts.some(x => x.kind === 'error'), wake.msg);
        const now = await chatsOnDisk(st, avatar);
        t.check('酒馆里更长的聊天没被改短', Object.keys(longer).every(f => now[f] === longer[f]));
    }
    await ui.page.route('**/api/characters/chats', r => r.fulfill({ json: { error: true } }));
    let got = false;
    ui.page.once('download', () => { got = true; });
    const save = await ui.press('memory_box_download');
    await ui.page.unroute('**/api/characters/chats');
    t.check('存档时出错：报错，不给一个空存档', !got && save.toasts.some(x => x.kind === 'error'), save.msg);
});

add('换一家新酒馆：接着聊、接着整理，再搬一次家', async t => {
    const [a, b, c] = await Promise.all([t.st({ name: 'st-甲' }), t.st({ name: 'st-乙' }), t.st({ name: 'st-丙' })]);
    const model = await t.model();
    const ui = await t.tavern(a, { model });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('在甲店说的第一句。');
    await ui.send('在甲店说的第二句。');
    const chat = (await ui.now()).chat;
    const s1 = await ui.summarize();
    const { file } = await ui.download(t.dir);

    const ui2 = await t.tavern(b, { model });
    const wake = await ui2.wakeFile(file);
    t.check('乙店：醒了', wake.toasts.some(x => x.kind === 'success'), wake.msg);
    compareChats(t, await chatsOnDisk(a, avatar), await chatsOnDisk(b, (await ui2.now()).avatar), { summaryIn: [`${chat}.jsonl`] });
    t.check('乙店："总结"里有摘要', await ui2.stSummary() === s1.shown);
    await ui2.send('在乙店说的。');
    const zip2 = await openZip((await ui2.download(t.dir)).file);
    t.check('乙店再存档：摘要还在存档里', zip2.character.summaries[`${chat}.jsonl`]?.text === s1.shown);
    const from = model.state.requests.length;
    const s2 = await ui2.summarize();
    const asked = model.state.requests.slice(from).filter(r => r.isSummary).map(r => r.text).join('\n');
    t.check('乙店整理摘要：接着甲店的往下整理，不从头来', asked.includes(s1.shown) && !asked.includes('在甲店说的第一句'));
    const f2 = (await ui2.download(t.dir)).file;

    const ui3 = await t.tavern(c, { model });
    await ui3.wakeFile(f2);
    t.check('丙店：条数对', (await ui3.now()).messages === 7);
    const shown = await ui3.stSummary();
    t.note(`丙店"总结"里是${shown === s2.shown ? '乙店整理的新摘要' : shown === s1.shown ? '甲店那份旧摘要（已知问题，见报告）' : `别的：${shown}`}`);
    t.check('丙店：再存档，摘要是最新的', (await openZip((await ui3.download(t.dir)).file)).character.summaries[`${chat}.jsonl`]?.text === s2.shown);
});

add('两家酒馆各聊各的：没整理过的话，不能当成整理过', async t => {
    const [a, b, c] = await Promise.all([t.st({ name: 'st-甲' }), t.st({ name: 'st-乙' }), t.st({ name: 'st-丙' })]);
    const model = await t.model();
    const ui = await t.tavern(a, { model });
    await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('分开以前说的。');
    const f1 = (await ui.download(t.dir)).file;

    // 乙店比甲店短，丙店比甲店长，两家都有甲店没有的话
    const others = [['乙', await t.tavern(b, { model }), 1], ['丙', await t.tavern(c, { model }), 3]];
    for (const [shop, other, n] of others) {
        await other.wakeFile(f1);
        for (let i = 1; i <= n; i++) await other.send(`只在${shop}店说的第 ${i} 句。`);
    }
    for (let i = 1; i <= 2; i++) await ui.send(`只在甲店说的第 ${i} 句。`);
    const s1 = await ui.summarize();
    const f2 = (await ui.download(t.dir)).file;

    for (const [shop, other, n] of others) {
        const before = (await other.now()).messages;
        const wake = await other.wakeFile(f2);
        t.check(`${shop}店：唤醒没动这段聊天`, (await other.now()).messages === before, wake.msg);
        const from = model.state.requests.length;
        await other.summarize();
        const asked = model.state.requests.slice(from).filter(r => r.isSummary).map(r => r.text).join('\n');
        const sent = Array.from({ length: n }, (_, i) => asked.includes(`只在${shop}店说的第 ${i + 1} 句`)).filter(Boolean).length;
        t.check(`${shop}店：自己的话都送去整理了`, sent === n, `${sent}/${n} 句`);
        t.check(`${shop}店：没有把甲店的摘要当成自己的`, !asked.includes(s1.shown));
    }
});

add('懒加载角色（lazyLoadCharacters）打开时', async t => {
    const st = await t.st({ lazy: true });
    const ui = await t.tavern(st, { model: await t.model() });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('你好。');
    const before = await chatsOnDisk(st, avatar);
    const { file } = await ui.download(t.dir);
    // 刷新页面，再唤醒：TA 还在，不能多导一张
    await ui.close();
    const ui2 = await t.tavern(st);
    await ui2.page.waitForFunction(() => SillyTavern.getContext().characters.some(x => x.name === '小雪')); // 列表偶尔比页面晚到
    t.check('准备好了：列表里是"浅"的卡', await ui2.ctx(c => c.characters.find(x => x.name === '小雪')?.shallow === true));
    await ui2.wakeFile(file);
    const cards = (await fs.readdir(st.charactersDir)).filter(f => f.startsWith('小雪'));
    t.check('没有多出一张卡', cards.length === 1, cards.join('、'));
    t.check('聊天没被动', JSON.stringify(await chatsOnDisk(st, avatar)) === JSON.stringify(before));
    await ui2.deleteCurrentCharacter();
    await ui2.wakeFile(file);
    compareChats(t, before, await chatsOnDisk(st, (await ui2.now()).avatar));
});

add('手机和电脑同时开着：这边的角色列表是旧的，唤醒不能多导一张卡', async t => {
    const st = await t.st();
    const old = await t.tavern(st); // 先开着，后面的事它都不知道
    const ui = await t.tavern(st, { model: await t.model() });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('你好。');
    const before = await chatsOnDisk(st, avatar);
    const { file } = await ui.download(t.dir);
    t.check('准备好了：这边还不知道有 TA', await old.ctx(c => !c.characters.some(x => x.name === '小雪')));
    const wake = await old.wakeFile(file);
    const cards = (await fs.readdir(st.charactersDir)).filter(f => f.startsWith('小雪'));
    t.check('没有多出一张卡', cards.length === 1, `${cards.join('、')}｜${wake.msg}`);
    t.check('打开的就是 TA', (await old.now()).avatar === avatar);
    t.check('聊天没被动', JSON.stringify(await chatsOnDisk(st, avatar)) === JSON.stringify(before));
});

add('会"思考"的模型：草稿不能混进摘要', async t => {
    const st = await t.st();
    const model = await t.model();
    const ui = await t.tavern(st, { model });
    await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('你好。');
    model.state.summaryMode = 'think';
    const s = await ui.summarize();
    t.check('摘要里没有思考过程', s.shown?.startsWith(SUMMARY_MARK) && !s.shown.includes('草稿'), s.shown);
});

add('不规范的卡：缺字段也能存、能唤醒', async t => {
    const st = await t.st();
    const ui = await t.tavern(st, { model: await t.model() });
    // 只有名字、简介和开场白的 v2 卡。插件要往卡里写 ID，得确认缺字段时也写得进去
    const avatar = await ui.importCard('缺字段.json', JSON.stringify({
        spec: 'chara_card_v2', spec_version: '2.0', data: { name: '阿缺', first_mes: '我少了点东西。', description: '编的。', extensions: {} },
    }));
    await ui.openCharacter(avatar);
    // 不能点"新聊天"：那会让 ST 重存一遍卡，顺手把字段补全，就试不到了
    const one = (await ui.now()).chat;
    await ui.send('你好。');
    const before = await chatsOnDisk(st, avatar);
    const z1 = await openZip((await ui.download(t.dir)).file);
    // 刷新以后再存一次：还是同一个 TA
    await ui.close();
    const ui2 = await t.tavern(st, { model: await t.model() });
    await ui2.openCharacter(avatar);
    const { file } = await ui2.download(t.dir);
    const z2 = await openZip(file);
    t.check('准备好了：卡确实缺字段', !('mes_example' in readCard(Buffer.from(await z1.character.card.arrayBuffer()))));
    t.check('刷新后再存档，还是同一个 ID', z1.characters[0].character_id === z2.characters[0].character_id);
    await ui2.deleteCurrentCharacter();
    const wake = await ui2.wakeFile(file);
    t.check('唤醒成功', wake.toasts.some(x => x.kind === 'success'), wake.msg);
    const now = await ui2.now();
    t.check('打开的是上次聊的那段', now.chat === one, String(now.chat));
    const cards = (await fs.readdir(st.charactersDir)).filter(f => f.startsWith('阿缺'));
    compareChats(t, before, await chatsOnDisk(st, cards[0] ?? 'x.png'));
    await ui2.wakeFile(file);
    t.check('再唤醒一次，没有多出一张卡', (await fs.readdir(st.charactersDir)).filter(f => f.startsWith('阿缺')).length === 1);
});

add('从 GitHub 安装：扩展面板 → 安装扩展程序', async t => {
    const st = await t.st({ plugin: false });
    const ui = await t.tavern(st, { plugin: false });
    // 默认装 README 里写的地址和默认分支；INSTALL_BRANCH 可以换成别的分支
    await ui.installExtension('https://github.com/kiming010/hunqi-st', process.env.INSTALL_BRANCH);
    await ui.page.locator('#memory_box_download, #hunqi_download').waitFor({ state: 'attached', timeout: 60_000 });
    const [dir] = await fs.readdir(path.join(st.user, 'extensions'));
    const manifest = JSON.parse(await fs.readFile(path.join(st.user, 'extensions', dir, 'manifest.json'), 'utf8'));
    t.note(`装在 extensions/${dir}，版本 ${manifest.version}`);
    await ui.page.reload();
    await ui.page.locator('.inline-drawer-header', { hasText: manifest.display_name }).waitFor({ state: 'attached', timeout: 60_000 });
    t.check('刷新以后面板还在', true, manifest.display_name);
});

// ==================== 文件夹路线：真的系统窗口、真的磁盘文件夹 ====================

add('文件夹路线：选文件夹→存档→整理→删角色→唤醒', async t => {
    const st = await t.st();
    const model = await t.model();
    const screen = await t.screen();
    const box = path.join(t.dir, 'usb');
    await fs.mkdir(box);
    let ui = await t.tavern(st, { url: st.localUrl, model, screen });
    const env = await ui.page.evaluate(() => ({ secure: isSecureContext, picker: typeof window.showDirectoryPicker }));
    t.check('页面处在安全环境，有选文件夹的功能', env.secure && env.picker === 'function', JSON.stringify(env));

    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    for (let i = 0; i < 3; i++) await ui.send(`第一段第 ${i} 句。`);
    const one = await ui.ctx(c => c.getCurrentChatId());
    const two = await ui.newChat();
    await ui.send('第二段。');
    const pick = await ui.press('memory_box_connect', { during: () => screen.chooseFolder(box) });
    t.check('连上了文件夹', (await ui.page.locator('#memory_box_status').textContent()).includes('usb'), pick.msg);
    const save = await ui.press('memory_box_save');
    t.check('存档成功', save.toasts.some(x => x.kind === 'success'), save.msg);

    const charDir = path.join(box, 'characters', (await fs.readdir(path.join(box, 'characters')))[0]);
    const inBox = f => fs.readFile(path.join(charDir, 'chats', f), 'utf8');
    const disk = await chatsOnDisk(st, avatar);
    for (const [f, raw] of Object.entries(disk)) t.check(`U 盘里的 ${f} 和服务端一字不差`, await inBox(f) === raw);

    // 内容没变就不重写
    const mtime = async f => (await fs.stat(path.join(charDir, 'chats', f))).mtimeMs;
    const m0 = await mtime(`${one}.jsonl`);
    const again = await ui.press('memory_box_save');
    t.check('没变就不重写', await mtime(`${one}.jsonl`) === m0 && again.msg.includes('2 段没变'), again.msg);

    // 删掉几条再存：旧版本进 _old
    await ui.openChat(one);
    await ui.deleteMessagesFrom(3);
    const short = await ui.press('memory_box_save');
    const old = await fs.readdir(path.join(charDir, 'chats', '_old')).catch(() => []);
    t.check('删了几条再存：旧版本进了 _old，一字不差', old.length === 1 && await fs.readFile(path.join(charDir, 'chats', '_old', old[0]), 'utf8') === disk[`${one}.jsonl`], old.join('、'));
    t.check('告诉用户旧版本留着', short.toasts.some(x => x.kind === 'warning' && x.msg.includes('（4 条）')), short.toasts.map(x => x.msg).join('；'));
    t.check('U 盘里现在是短的那份', await inBox(`${one}.jsonl`) === (await chatsOnDisk(st, avatar))[`${one}.jsonl`]);

    // 整段删掉再存：U 盘里还在
    await ui.deleteChat(two);
    t.check('准备好了：酒馆里没有第二段了', !(`${two}.jsonl` in await chatsOnDisk(st, avatar)));
    await ui.press('memory_box_save');
    t.check('酒馆里整段删掉：U 盘里还在', await inBox(`${two}.jsonl`) === disk[`${two}.jsonl`]);

    const sum = await ui.summarize();
    t.check('摘要写进了 U 盘', JSON.parse(await fs.readFile(path.join(charDir, 'summary', `${one}.json`), 'utf8')).text === sum.shown, sum.msg);
    const before = { ...await chatsOnDisk(st, avatar), [`${two}.jsonl`]: disk[`${two}.jsonl`] };
    await ui.deleteCurrentCharacter();

    // 关掉浏览器再打开：记得文件夹，点按钮时再问一次权限
    await ui.close();
    ui = await t.tavern(st, { url: st.localUrl, screen });
    t.check('重开浏览器还记得文件夹', (await ui.page.locator('#memory_box_status').textContent()).includes('usb'));
    const perm = await ui.page.evaluate(() => new Promise((resolve, reject) => {
        const r = indexedDB.open('memory_box', 2);
        r.onerror = () => reject(r.error);
        r.onsuccess = () => { const q = r.result.transaction('handles').objectStore('handles').get('root'); q.onsuccess = async () => resolve(await q.result.queryPermission({ mode: 'readwrite' })); };
    }));
    t.note(`重开以后的权限是 ${perm}`);
    const options = await ui.page.locator('#memory_box_select option').allTextContents();
    t.check('没拿到权限时，不乱说"还没有 TA"', !options.join('').includes('还没有 TA'), options.join('、'));
    // 点"唤醒"：Chrome 问要不要允许，允许以后列表就出来了，选好再点一次
    const ask = await ui.press('memory_box_wake', { during: () => screen.answerAgain(true) });
    const listed = await ui.page.locator('#memory_box_select option').allTextContents();
    t.check('点"唤醒"就能要到权限，不用重新选文件夹', listed.some(x => x.startsWith('小雪')), `${listed.join('、')}｜${ask.toasts.map(x => x.msg).join('；')}`);
    const wake = await ui.press('memory_box_wake');
    await ui.idle();
    t.check('唤醒成功', wake.toasts.some(x => x.kind === 'success'), wake.msg);
    const now = await ui.now();
    t.check('打开的是上次聊的那段', now.chat === one, now.chat);
    if (!now.avatar) return;
    compareChats(t, before, await chatsOnDisk(st, now.avatar), { summaryIn: [`${one}.jsonl`] });
    t.check('ST"总结"里有摘要', await ui.stSummary() === sum.shown);
    t.check('插件没有报错', !ui.errors.length, ui.errors.join(' | '));
});
cases.at(-1).needsScreen = true;

add('文件夹路线：重开浏览器后不给权限', async t => {
    const st = await t.st();
    const model = await t.model();
    const screen = await t.screen();
    const box = path.join(t.dir, 'usb');
    await fs.mkdir(box);
    let ui = await t.tavern(st, { url: st.localUrl, model, screen });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    await ui.send('你好。');
    await ui.press('memory_box_connect', { during: () => screen.chooseFolder(box) });
    await ui.press('memory_box_save');
    await ui.close();

    ui = await t.tavern(st, { url: st.localUrl, model, screen });
    await ui.openCharacter(avatar);
    // 点"整理摘要"，权限点"不允许"，选文件夹点取消：摘要应该改存浏览器，不能白整理
    await ui.panel();
    await ui.page.locator('#memory_box_summarize').click();
    const popup = ui.page.locator('dialog[open] .memory-box-summary');
    const appears = ms => popup.waitFor({ timeout: ms }).then(() => true, () => false);
    let asked = await screen.answerAgain(false) ? 1 : 0;
    // v0.3 会用另一种样子的提示再问一遍，然后弹选文件夹的窗口
    if (!await appears(4000)) {
        if (!await screen.pickerOpen()) { await screen.answer(false); asked++; }
        if (await screen.pickerOpen()) await screen.cancelFolder();
    }
    t.check('点了"不允许"，不再接着问第二遍', asked === 1, `问了 ${asked} 次`);
    const shown = await appears(5000) ? await popup.textContent() : null;
    if (shown) await ui.page.locator('dialog[open] .popup-button-ok').click();
    await ui.boxIdle();
    t.check('整理出来的摘要没有白费', !!shown, `${await ui.message()}（调用了模型 ${model.state.summaries} 次）`);
    const zip = await openZip((await ui.download(t.dir)).file);
    t.check('下载存档文件时带上了它', shown && Object.values(zip.character.summaries)[0]?.text === shown);
});
cases.at(-1).needsScreen = true;

add('文件夹路线：特殊名字写进真的磁盘', async t => {
    const st = await t.st();
    const screen = await t.screen();
    const box = path.join(t.dir, 'usb');
    await fs.mkdir(box);
    const ui = await t.tavern(st, { url: st.localUrl, model: await t.model(), screen });
    const avatar = await ui.createCharacter({ name: '小雪🌸 雪·の·娘 100% #1', first: '名字很怪吧。' });
    await ui.send('不怪。');
    const renamed = await ui.renameChat(await ui.ctx(c => c.getCurrentChatId()), '第①段 🌙【雪夜】 #2 100% & \'引号\' ~终~');
    const before = await chatsOnDisk(st, avatar);
    await ui.press('memory_box_connect', { during: () => screen.chooseFolder(box) });
    const save = await ui.press('memory_box_save');
    t.check('存档成功', save.toasts.some(x => x.kind === 'success'), save.msg);
    const [id] = await fs.readdir(path.join(box, 'characters'));
    t.check('磁盘上的文件名和内容都对', await fs.readFile(path.join(box, 'characters', id, 'chats', `${renamed}.jsonl`), 'utf8').catch(e => e.message) === before[`${renamed}.jsonl`], renamed);
    await ui.deleteCurrentCharacter();
    await ui.press('memory_box_wake');
    await ui.idle();
    const now = await ui.now();
    t.check('打开的是那一段', now.chat === renamed);
    compareChats(t, before, now.avatar ? await chatsOnDisk(st, now.avatar) : {});
});
cases.at(-1).needsScreen = true;

add('删了几条又接着聊：原话不能丢', async t => {
    const st = await t.st();
    const screen = await t.screen();
    const box = path.join(t.dir, 'usb');
    await fs.mkdir(box);
    const model = await t.model();
    const ui = await t.tavern(st, { url: st.localUrl, model, screen });
    const avatar = await ui.createCharacter({ name: MAIN_NAME, first: '开场白' });
    for (let i = 1; i <= 3; i++) await ui.send(`旧话 ${i}。`);
    await ui.press('memory_box_connect', { during: () => screen.chooseFolder(box) });
    await ui.press('memory_box_save');
    const [id] = await fs.readdir(path.join(box, 'characters'));
    const dir = path.join(box, 'characters', id);
    const [file] = await fs.readdir(path.join(dir, 'chats'));

    // 一、删掉几条，又聊得更长，再存
    await ui.deleteMessagesFrom(3); // 剩开场白和"旧话 1"那一对
    for (let i = 1; i <= 3; i++) await ui.send(`新话 ${i}。`);
    await ui.press('memory_box_save');
    const all = (await Promise.all((await fs.readdir(dir, { recursive: true })).filter(f => f.endsWith('.jsonl')).map(f => fs.readFile(path.join(dir, f), 'utf8')))).join('\n');
    t.check('删了 4 条又聊了 6 条再存：被删的话在记忆盒子里还在', all.includes('旧话 2。') && all.includes('旧话 3。'), (await fs.readdir(path.join(dir, 'chats', '_old')).catch(() => [])).join('、') || '没有 _old');

    // 二、整理过以后删几条，再聊回同样多
    await ui.summarize();
    await ui.deleteMessagesFrom(5);
    for (let i = 1; i <= 2; i++) await ui.send(`后来的话 ${i}。`);
    const n = model.state.requests.length;
    const again = await ui.summarize();
    const asked = model.state.requests.slice(n).map(r => r.text).join();
    t.check('整理过、删 4 条、又聊 4 条，再整理：新的 4 条整理进去了', asked.includes('后来的话 1') && !asked.includes('新话 1'), again.msg);

    // 三、存完以后删掉几条、又说了新的，总数比存档少，这时唤醒
    await ui.press('memory_box_save');
    await ui.deleteMessagesFrom(3);
    await ui.send('存档里没有的话。');
    const wake = await ui.press('memory_box_wake');
    await ui.idle();
    const now = await chatsOnDisk(st, avatar);
    t.check('酒馆里较短、但有存档里没有的话：唤醒不能盖掉', now[file].includes('存档里没有的话。'));
    t.check('告诉用户为什么没动、怎么办', wake.toasts.some(x => x.kind === 'warning' && x.msg.includes('先在酒馆里删掉这段')), wake.msg);
});
cases.at(-1).needsScreen = true;

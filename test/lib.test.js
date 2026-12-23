// 本地测试：用电脑上的真文件夹模拟记忆盒子，跑一遍存档、摘要、读出来的逻辑。
// 运行：cd memory-box-st && npm test
// 想留下测试生成的记忆盒子文件夹看看：MEMORY_BOX_TEST_DIR=/某个目录 npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    countMessages, parseJsonl, saveCharacter, listCharacters, loadCharacter,
    readSummary, writeSummary, chunkMessages, buildSummaryPrompt, putSummaryIntoChat, cleanText, cleanReply,
    MemDir, zipDir, unzipToDir, crc32, findBoxRoot, findAvatarById, countLost, summaryStart, summaryFits,
} from '../lib.js';

// ---------- 用 Node 的文件系统模拟浏览器的 FileSystemDirectoryHandle ----------

const notFound = () => new DOMException('not found', 'NotFoundError');

class NodeFile {
    kind = 'file';
    constructor(p) { this.p = p; this.name = path.basename(p); }
    async getFile() { return new Blob([await fs.readFile(this.p)]); }
    async createWritable() {
        const parts = [];
        const p = this.p;
        return {
            async write(d) { parts.push(d); },
            async close() {
                const buf = Buffer.from(await new Blob(parts).arrayBuffer());
                await fs.writeFile(`${p}.tmp`, buf);
                await fs.rename(`${p}.tmp`, p);
            },
        };
    }
}

class NodeDir {
    kind = 'directory';
    constructor(p) { this.p = p; this.name = path.basename(p); }
    async getDirectoryHandle(name, { create = false } = {}) {
        const q = path.join(this.p, name);
        try {
            await fs.stat(q);
        } catch (e) {
            if (e.code !== 'ENOENT') throw e;
            if (!create) throw notFound();
            await fs.mkdir(q);
        }
        return new NodeDir(q);
    }
    async getFileHandle(name, { create = false } = {}) {
        const q = path.join(this.p, name);
        try {
            await fs.stat(q);
        } catch (e) {
            if (e.code !== 'ENOENT') throw e;
            if (!create) throw notFound();
            await fs.writeFile(q, '');
        }
        return new NodeFile(q);
    }
    async *entries() {
        for (const d of await fs.readdir(this.p, { withFileTypes: true })) {
            const q = path.join(this.p, d.name);
            yield [d.name, d.isDirectory() ? new NodeDir(q) : new NodeFile(q)];
        }
    }
}

async function freshRoot(label) {
    const base = process.env.MEMORY_BOX_TEST_DIR || os.tmpdir();
    await fs.mkdir(base, { recursive: true });
    const dir = await fs.mkdtemp(path.join(base, `memory-box-${label}-`));
    return new NodeDir(dir);
}

// ---------- 测试数据：ST 格式的聊天 ----------

function stChat(n, { integrity = 'abc' } = {}) {
    const lines = [JSON.stringify({ chat_metadata: { integrity }, user_name: 'unused', character_name: 'unused' })];
    for (let i = 0; i < n; i++) {
        const isUser = i % 2 === 1;
        lines.push(JSON.stringify({
            name: isUser ? '我' : '小雪',
            is_user: isUser,
            is_system: false,
            send_date: `2026-11-19T10:${String(i).padStart(2, '0')}:00`,
            mes: isUser ? `第 ${i} 句，我说的` : `第 ${i} 句，<b>小雪</b>说的`,
            extra: {},
        }));
    }
    return lines.join('\n');
}

const CARD = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: 'image/png' });
const CHAR = { charId: 'character-1', name: '小雪', avatar: '小雪.png', activeChat: '小雪 - 第一段' };

// ---------- 聊天原件 ----------

test('数消息：表头不算，空行不算', () => {
    assert.equal(countMessages(stChat(5)), 5);
    assert.equal(countMessages(stChat(5) + '\n\n'), 5);
    assert.equal(countMessages(''), 0);
});

test('解析 JSONL：坏行跳过', () => {
    assert.equal(parseJsonl(stChat(3) + '\n{坏行').length, 4);
});

// ---------- 存档 ----------

test('第一次存档：卡、聊天原件、清单都在，原件一个字节不改', async () => {
    const root = await freshRoot('first');
    const raw = stChat(4);
    const report = await saveCharacter(root, { ...CHAR, card: CARD, chats: [{ file: '小雪 - 第一段.jsonl', raw }] });

    assert.equal(report.written, 1);
    assert.equal(report.messages, 4);
    const dir = path.join(root.p, 'characters', 'character-1');
    assert.equal(await fs.readFile(path.join(dir, 'chats', '小雪 - 第一段.jsonl'), 'utf8'), raw);
    assert.equal((await fs.readFile(path.join(dir, 'card.png'))).length, 7);
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'character.json'), 'utf8'));
    assert.equal(manifest.name, '小雪');
    assert.equal(manifest.active_chat, '小雪 - 第一段');
    assert.equal(manifest.chats['小雪 - 第一段.jsonl'].messages, 4);
    assert.ok(await fs.stat(path.join(root.p, 'memory-box.json')));
});

test('内容没变：不重写', async () => {
    const root = await freshRoot('same');
    const chats = [{ file: 'a.jsonl', raw: stChat(3) }];
    await saveCharacter(root, { ...CHAR, chats });
    const report = await saveCharacter(root, { ...CHAR, chats });
    assert.equal(report.unchanged, 1);
    assert.equal(report.written, 0);
});

test('聊天变长：直接覆盖，不留旧版', async () => {
    const root = await freshRoot('longer');
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(3) }] });
    const report = await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(6) }] });
    assert.equal(report.written, 1);
    assert.equal(report.kept.length, 0);
    await assert.rejects(fs.stat(path.join(root.p, 'characters', 'character-1', 'chats', '_old')));
});

test('酒馆里删了消息：旧版本先留进 _old，再覆盖', async () => {
    const root = await freshRoot('shorter');
    const longRaw = stChat(10);
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: longRaw }] });
    const report = await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(7) }] });

    assert.deepEqual(report.kept, [{ file: 'a.jsonl', lost: 3 }]);
    const oldDir = path.join(root.p, 'characters', 'character-1', 'chats', '_old');
    const kept = await fs.readdir(oldDir);
    assert.equal(kept.length, 1);
    assert.equal(await fs.readFile(path.join(oldDir, kept[0]), 'utf8'), longRaw);
    const manifest = JSON.parse(await fs.readFile(path.join(root.p, 'characters', 'character-1', 'character.json'), 'utf8'));
    assert.equal(manifest.kept_old.length, 1);
    assert.equal(manifest.kept_old[0].messages, 10);
});

/** 把几句话拼成一段聊天 */
const talk = (...lines) => [JSON.stringify({ chat_metadata: {} }), ...lines.map(l => JSON.stringify(typeof l === 'string' ? { mes: l } : l))].join('\n');

test('酒馆里删了几条、又接着聊得更长：旧版本也要留进 _old', async () => {
    const root = await freshRoot('rewound');
    const before = talk('一', '二', '三', '四');
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: before }] });
    const report = await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: talk('一', '二', '新三', '新四', '新五') }] });
    assert.deepEqual(report.kept, [{ file: 'a.jsonl', lost: 2 }]);
    const oldDir = path.join(root.p, 'characters', 'character-1', 'chats', '_old');
    assert.equal(await fs.readFile(path.join(oldDir, (await fs.readdir(oldDir))[0]), 'utf8'), before);
});

test('数丢了几句原话：重复的话按次数算，划走的 swipe 还在就不算丢', () => {
    const msgs = (...l) => parseJsonl(talk(...l)).slice(1);
    assert.equal(countLost(msgs('一', '二'), msgs('一', '二', '三')), 0);
    assert.equal(countLost(msgs('嗯', '嗯', '嗯'), msgs('嗯', '好')), 2);
    assert.equal(countLost(msgs('一', '旧回答'), msgs('一', { mes: '新回答', swipes: ['旧回答', '新回答'] })), 0);
    assert.equal(countLost(msgs('一', '旧回答'), msgs('一', '重新生成的')), 1);
    assert.equal(countLost([], msgs('一')), 0);
});

test('酒馆里整段聊天没了：记忆盒子里的原样留着', async () => {
    const root = await freshRoot('gone');
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(3) }, { file: 'b.jsonl', raw: stChat(2) }] });
    const report = await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(3) }] });
    assert.deepEqual(report.onlyInBox, ['b.jsonl']);
    const character = await loadCharacter(root, 'character-1');
    assert.deepEqual(character.chats.map(c => c.file).sort(), ['a.jsonl', 'b.jsonl']);
});

test('存到一半断了（U 盘被拔、写不进去）：再存一次就全了，旧版本也不丢', async () => {
    const root = await freshRoot('broken');
    const long = stChat(8);
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: long }, { file: 'b.jsonl', raw: stChat(2) }] });

    // a 变短、b 变长；写 b 的时候断掉
    const next = [{ file: 'a.jsonl', raw: stChat(5) }, { file: 'b.jsonl', raw: stChat(4) }];
    const write = NodeFile.prototype.createWritable;
    NodeFile.prototype.createWritable = function () {
        if (this.name === 'b.jsonl') throw new DOMException('写不进去', 'NotFoundError');
        return write.call(this);
    };
    try {
        await assert.rejects(saveCharacter(root, { ...CHAR, chats: next }));
    } finally {
        NodeFile.prototype.createWritable = write;
    }
    await saveCharacter(root, { ...CHAR, chats: next });
    const character = await loadCharacter(root, 'character-1');
    assert.deepEqual(Object.fromEntries(character.chats.map(c => [c.file, c.raw])), Object.fromEntries(next.map(c => [c.file, c.raw])));
    const oldDir = path.join(root.p, 'characters', 'character-1', 'chats', '_old');
    const kept = await fs.readdir(oldDir);
    assert.equal(await fs.readFile(path.join(oldDir, kept[0]), 'utf8'), long);
});

// ---------- 读出来 ----------

test('列出记忆盒子里的 TA，再整个读出来', async () => {
    const root = await freshRoot('load');
    const raw = stChat(4);
    await saveCharacter(root, { ...CHAR, card: CARD, chats: [{ file: 'a.jsonl', raw }] });
    await saveCharacter(root, { charId: 'character-2', name: '阿哲', avatar: '阿哲.png', chats: [{ file: 'x.jsonl', raw: stChat(2) }] });
    await writeSummary(root, 'character-1', 'a.jsonl', { text: '我们认识了。', covered: 4 });

    const characters = await listCharacters(root);
    assert.equal(characters.length, 2);
    assert.deepEqual(characters.map(s => s.name).sort(), ['小雪', '阿哲']);

    const character = await loadCharacter(root, 'character-1');
    assert.equal(character.manifest.name, '小雪');
    assert.equal(character.chats[0].raw, raw);
    assert.equal((await character.card.arrayBuffer()).byteLength, 7);
    assert.equal(character.summaries['a.jsonl'].text, '我们认识了。');
});

test('空文件夹：没有 TA，不报错', async () => {
    const root = await freshRoot('empty');
    assert.deepEqual(await listCharacters(root), []);
    assert.equal(await readSummary(root, 'nobody', 'a.jsonl'), null);
});

// ---------- 认人：同名的卡 ----------

const card = (avatar, name, charId) => ({ avatar, name, data: { extensions: charId ? { memory_box: { character_id: charId } } : {} } });

test('认人：记得的文件名现在是另一个人，不能认错', async () => {
    // 小雪删掉以后，新来的同名角色用上了同一个文件名
    assert.equal(await findAvatarById([card('小雪.png', '小雪')], 'id-旧', { avatar: '小雪.png' }), null);
    assert.equal(await findAvatarById([card('小雪.png', '小雪', 'id-乙')], 'id-甲', { avatar: '小雪.png' }), null);
});

test('认人：文件名变了，靠卡里的 ID 找到；except 用来跳过自己', async () => {
    const list = [card('小雪.png', '小雪', 'id-乙'), card('小雪1.png', '小雪', 'id-甲'), card('小雪_1.png', '小雪', 'id-甲')];
    assert.equal(await findAvatarById(list, 'id-甲', { avatar: '小雪.png' }), '小雪1.png');
    assert.equal(await findAvatarById(list, 'id-甲', { avatar: '小雪_1.png' }), '小雪_1.png');
    assert.equal(await findAvatarById(list, 'id-甲', { avatar: '小雪1.png', except: '小雪1.png' }), '小雪_1.png');
    assert.equal(await findAvatarById(list, 'id-丙'), null);
});

test('认人：ST 懒加载时卡是"浅"的，把可能是 TA 的读全了再看', async () => {
    const full = { '小雪.png': card('小雪.png', '小雪', 'id-乙'), '小雪1.png': card('小雪1.png', '小雪', 'id-甲'), '阿哲.png': card('阿哲.png', '阿哲', 'id-哲') };
    const list = Object.values(full).map(c => ({ avatar: c.avatar, name: c.name, shallow: true, data: { extensions: {} } }));
    const loaded = [];
    const load = async avatar => { loaded.push(avatar); return full[avatar]; };
    assert.equal(await findAvatarById(list, 'id-甲', { name: '小雪', load }), '小雪1.png');
    assert.ok(!loaded.includes('阿哲.png'), '名字对不上的不用读');
    assert.equal(await findAvatarById(list, 'id-哲', { avatar: '阿哲.png', name: '小雪', load }), '阿哲.png');
});

// ---------- 摘要 ----------

test('切段：跳过系统消息，去掉 HTML，按字数切，从上次整理到的地方开始', () => {
    const messages = parseJsonl(stChat(6)).slice(1);
    messages[2].is_system = true;
    const all = chunkMessages(messages, 0, 100000);
    assert.equal(all.length, 1);
    assert.equal(all[0].to, 6);
    assert.ok(!all[0].text.includes('第 2 句'));
    assert.ok(!all[0].text.includes('<b>'));

    const small = chunkMessages(messages, 0, 30);
    assert.ok(small.length > 1);
    assert.equal(small.at(-1).to, 6);
    for (let i = 1; i < small.length; i++) assert.equal(small[i].from, small[i - 1].to);

    assert.equal(chunkMessages(messages, 4, 100000)[0].from, 4);
    assert.deepEqual(chunkMessages(messages, 6, 100000), []);
});

test('接着整理：整理完以后删了几条、又聊回来，新的那几条不能漏', () => {
    const at = m => `2026-11-19T10:${String(m).padStart(2, '0')}:00.000Z`;
    const messages = [0, 1, 2, 3, 40, 41].map(m => ({ mes: `${m}`, send_date: at(m) }));
    // 10:30 整理到第 6 条，之后删到只剩 4 条，又聊了 2 条
    assert.equal(summaryStart(messages, { covered: 6, updated_at: at(30) }), 4);
    assert.equal(summaryStart(messages, { covered: 6, updated_at: at(50) }), 6, '没删过，照旧');
    assert.equal(summaryStart(messages, { covered: 9, updated_at: at(50) }), 6, '删短了');
    assert.equal(summaryStart(messages, null), 0);
    // 老版本 ST 的日期认不出来，就照旧按条数
    assert.equal(summaryStart(messages.map(m => ({ ...m, send_date: '2024-7-4 @12h 34m 56s 789ms' })), { covered: 6, updated_at: at(30) }), 6);
});

test('摘要能不能接着用：整理过的那几条，两边得一模一样', () => {
    const msgs = (...texts) => texts.map(mes => ({ mes }));
    const archived = msgs('一', '二', '甲三', '甲四');
    const s = { covered: 4 };
    assert.equal(summaryFits(s, archived, msgs('一', '二', '甲三', '甲四')), true, '一样的');
    assert.equal(summaryFits(s, archived, msgs('一', '二', '甲三', '甲四', '五')), true, '酒馆里接着聊了');
    assert.equal(summaryFits(s, archived, msgs('一', '二', '乙三')), false, '酒馆里短，自己聊了别的');
    assert.equal(summaryFits(s, archived, msgs('一', '二', '乙三', '乙四', '乙五')), false, '酒馆里长，自己聊了别的');
    assert.equal(summaryFits({ covered: 2 }, archived, msgs('一', '二', '乙三')), true, '分开以前就整理好的，照用');
    assert.equal(summaryFits(s, archived.slice(0, 2), msgs('一', '二', '乙三')), false, '存档后来删短了');
    assert.equal(summaryFits(undefined, archived, msgs('乙一')), true, '没有摘要，没什么可丢的');
});

test('摘要提示词：带上旧摘要和新对话', () => {
    const { systemPrompt, prompt } = buildSummaryPrompt('旧的', '小雪：你好', '小雪', '我');
    assert.ok(systemPrompt.includes('小雪'));
    assert.ok(prompt.includes('旧的'));
    assert.ok(prompt.includes('小雪：你好'));
    assert.ok(buildSummaryPrompt('', 'x', 'a', 'b').prompt.includes('（还没有）'));
});

test('倒回 ST：摘要放进倒数第二条消息的 extra.memory', () => {
    const arr = parseJsonl(stChat(4));
    assert.equal(putSummaryIntoChat(arr, '摘要'), true);
    assert.equal(arr[arr.length - 2].extra.memory, '摘要');
    assert.equal(arr[arr.length - 1].extra.memory, undefined);
});

test('倒回 ST：聊天里已经有 ST 自己的摘要，就不动', () => {
    const arr = parseJsonl(stChat(4));
    arr[2].extra.memory = 'ST 原来的';
    assert.equal(putSummaryIntoChat(arr, '摘要'), false);
    assert.equal(arr[arr.length - 2].extra.memory, undefined);
});

test('倒回 ST：只有一条消息时放不下', () => {
    assert.equal(putSummaryIntoChat(parseJsonl(stChat(1)), '摘要'), false);
    assert.equal(putSummaryIntoChat(parseJsonl(stChat(4)), ''), false);
});

test('cleanText：去标签、压空行', () => {
    assert.equal(cleanText('<div>你好</div>\n\n\n\n再见'), '你好\n\n再见');
});

test('cleanText：颜文字和小于号不是标签，中间的话不能丢', () => {
    assert.equal(cleanText('好开心 >_<！今天下雪了，她说"等我" >_<'), '好开心 >_<！今天下雪了，她说"等我" >_<');
    assert.equal(cleanText('爱你 <3 今天也是 -> 明天也是'), '爱你 <3 今天也是 -> 明天也是');
    // 真的标签照样去掉：带属性的、换行的、中文名的、注释
    assert.equal(cleanText('<div\n class="a">好<br/></div><状态栏>开心</状态栏><!-- 藏着 -->'), '好开心');
});

test('模型的回答：去掉思考过程，只留摘要', () => {
    assert.equal(cleanReply('<think>先想一想</think>\n正文'), '正文');
    assert.equal(cleanReply('<thinking>\n想\n</thinking>\n\n正文'), '正文');
    assert.equal(cleanReply('有的接口会吃掉开头的标签\n</think>\n正文'), '正文');
    assert.equal(cleanReply('<think>想得太久，还没说正文就到字数了'), '', '只有草稿，等于没回答');
    assert.equal(cleanReply('<p>正文</p>'), '正文');
    assert.equal(cleanReply(''), '');
});

// ---------- 存档文件（zip） ----------

test('crc32：和标准值一致', () => {
    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('存档文件：内存记忆盒子 → zip → 解回来，聊天原件、卡、摘要都一字不差', async () => {
    const mem = new MemDir('');
    const raw = stChat(300);
    await saveCharacter(mem, { ...CHAR, card: CARD, chats: [{ file: '小雪 - 第一段.jsonl', raw }] });
    await writeSummary(mem, 'character-1', '小雪 - 第一段.jsonl', { text: '我们认识了。', covered: 300 });

    const zip = await zipDir(mem);
    assert.ok(zip.size < Buffer.byteLength(raw), '文字应该被压缩');

    const back = await unzipToDir(zip);
    const character = await loadCharacter(back, 'character-1');
    assert.equal(character.chats[0].file, '小雪 - 第一段.jsonl');
    assert.equal(character.chats[0].raw, raw);
    assert.deepEqual(new Uint8Array(await character.card.arrayBuffer()), new Uint8Array(await CARD.arrayBuffer()));
    assert.equal(character.summaries['小雪 - 第一段.jsonl'].text, '我们认识了。');
    assert.equal(character.manifest.active_chat, '小雪 - 第一段');
});

test('存档文件：zip 被改坏了要报错，不能悄悄读出错的东西', async () => {
    const mem = new MemDir('');
    await saveCharacter(mem, { ...CHAR, chats: [{ file: 'a.jsonl', raw: 'x'.repeat(10) }] });
    const bytes = new Uint8Array(await (await zipDir(mem)).arrayBuffer());
    const i = bytes.indexOf('x'.charCodeAt(0));
    bytes[i] = 'y'.charCodeAt(0);
    await assert.rejects(unzipToDir(bytes), /坏了/);
    await assert.rejects(unzipToDir(new Uint8Array([1, 2, 3])), /不是一个 zip/);
});

test('存档文件：各种坏法都说"坏了"，不冒出英文报错', async () => {
    const mem = new MemDir('');
    await saveCharacter(mem, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(50) }] });
    const good = new Uint8Array(await (await zipDir(mem)).arrayBuffer());
    const end = good.length - 22;

    await assert.rejects(unzipToDir(good.subarray(300)), /坏了/, '少了开头一截');
    const offset = good.slice();
    new DataView(offset.buffer).setUint32(end + 16, 0xfffffff0, true);
    await assert.rejects(unzipToDir(offset), /坏了/, '目录位置指到文件外面');
    // 压缩过的内容坏在中间
    const at = Buffer.from(good).indexOf('a.jsonl') + 7;
    const flip = good.slice();
    for (let i = at + 20; i < at + 60; i++) flip[i] ^= 0xff;
    await assert.rejects(unzipToDir(flip), /坏了/, '内容坏了');
    await assert.rejects(unzipToDir(good.subarray(0, good.length >> 1)), /没下载完/, '下载到一半');
});

test('存档文件：中文 Windows 重新打包的 zip，文件名编码变了，也要认得', async () => {
    const mem = new MemDir('');
    const files = { '小雪.jsonl': stChat(3), '阿哲.jsonl': stChat(5), '花鸟.jsonl': stChat(7) };
    await saveCharacter(mem, { ...CHAR, chats: Object.entries(files).map(([file, raw]) => ({ file, raw })) });
    await writeSummary(mem, 'character-1', '阿哲.jsonl', { chat_file: '阿哲.jsonl', text: '阿哲的摘要', covered: 5 });

    // Windows 用 GBK 存文件名，不带 UTF-8 标记。"小雪"的 GBK 字节碰巧也是合法的 UTF-8，光猜编码会猜错
    const gbk = { ABCD: ['小雪', [0xd0, 0xa1, 0xd1, 0xa9]], EFGH: ['阿哲', [0xb0, 0xa2, 0xd5, 0xdc]], IJKL: ['花鸟', [0xbb, 0xa8, 0xc4, 0xf1]] };
    const charDir = await (await mem.getDirectoryHandle('characters')).getDirectoryHandle('character-1');
    for (const [dirName, ext] of [['chats', '.jsonl'], ['summary', '.json']]) {
        const dir = await charDir.getDirectoryHandle(dirName);
        for (const [placeholder, [name]] of Object.entries(gbk)) {
            if (!dir.files.has(name + ext)) continue;
            dir.files.set(placeholder + ext, dir.files.get(name + ext));
            dir.files.delete(name + ext);
        }
    }
    const bytes = Buffer.from(await (await zipDir(mem)).arrayBuffer());
    for (const [placeholder, [, code]] of Object.entries(gbk)) {
        for (let i = bytes.indexOf(`${placeholder}.json`); i >= 0; i = bytes.indexOf(`${placeholder}.json`, i + 1)) bytes.set(code, i);
    }
    for (let i = 0; i < bytes.length - 4; i++) {
        if (bytes.readUInt32LE(i) === 0x04034b50) bytes.writeUInt16LE(0, i + 6);
        if (bytes.readUInt32LE(i) === 0x02014b50) bytes.writeUInt16LE(0, i + 8);
    }

    const character = await loadCharacter(await unzipToDir(bytes), 'character-1');
    assert.deepEqual(character.missing, []);
    assert.deepEqual(Object.fromEntries(character.chats.map(c => [c.file, c.raw])), files);
    assert.equal(character.summaries['阿哲.jsonl']?.text, '阿哲的摘要');
});

test('读出来：清单里有、文件却不见了的聊天，要说出来', async () => {
    const root = await freshRoot('missing');
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(3) }, { file: 'b.jsonl', raw: stChat(2) }] });
    await fs.rm(path.join(root.p, 'characters', 'character-1', 'chats', 'b.jsonl'));
    const character = await loadCharacter(root, 'character-1');
    assert.deepEqual(character.chats.map(c => c.file), ['a.jsonl']);
    assert.deepEqual(character.missing, ['b.jsonl']);
    // 整个 chats 文件夹都没了
    await fs.rm(path.join(root.p, 'characters', 'character-1', 'chats'), { recursive: true });
    assert.deepEqual((await loadCharacter(root, 'character-1')).missing, ['a.jsonl', 'b.jsonl']);
});

test('存档文件：用户自己打包时多包了一层文件夹，也能找到记忆盒子', async () => {
    const outer = new MemDir('');
    const inner = await outer.getDirectoryHandle('我的记忆盒子', { create: true });
    await saveCharacter(inner, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(2) }] });
    const back = await unzipToDir(await zipDir(outer));
    const root = await findBoxRoot(back);
    assert.equal((await listCharacters(root)).length, 1);
});

test('存档文件：真文件夹也能直接打包', async () => {
    const root = await freshRoot('zip');
    await saveCharacter(root, { ...CHAR, chats: [{ file: 'a.jsonl', raw: stChat(5) }] });
    const back = await unzipToDir(await zipDir(root));
    assert.equal((await loadCharacter(back, 'character-1')).chats[0].raw, stChat(5));
});

// ---------- http 页面没有 crypto.subtle ----------

test('纯 JS 的 SHA-256：和浏览器自带的结果一样（各种长度都试）', async () => {
    const { sha256Js } = await import('../lib.js');
    const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 1000, 100000]) {
        const bytes = new TextEncoder().encode('小'.repeat(n).slice(0, n) + 'a'.repeat(n % 7));
        const want = hex(await crypto.subtle.digest('SHA-256', bytes));
        assert.equal(hex(sha256Js(bytes)), want, `长度 ${bytes.length}`);
    }
});

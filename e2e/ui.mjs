// 用无头浏览器点真的 ST 界面。这里只有"怎么点"，验收都在 cases.mjs。
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);

/** 找 Playwright：先找能直接 require 到的，再找环境变量 PLAYWRIGHT_DIR 指的地方。 */
export function loadChromium() {
    const places = ['playwright', 'playwright-core', process.env.PLAYWRIGHT_DIR].filter(Boolean);
    for (const p of places) {
        try { return require(p).chromium; } catch { /* 试下一个 */ }
    }
    throw new Error('找不到 Playwright。装在别处就用环境变量 PLAYWRIGHT_DIR 指过去，不要装进这个仓库');
}

export class Tavern {
    /** @param {import('playwright').Page} page */
    constructor(page, st) {
        this.page = page;
        this.st = st;
        this.errors = []; // 插件自己的报错。ST 自己的不算（比如没外网时连不上 Horde）
        page.setDefaultTimeout(20_000);
        page.on('pageerror', e => { if (String(e.stack).includes('memory-box-st')) this.errors.push(`没接住的报错：${e.message}`); });
        page.on('console', m => {
            if (m.type() === 'error' && (m.text().includes('记忆盒子') || m.location().url.includes('memory-box-st'))) this.errors.push(m.text());
        });
    }

    /** 打开 ST，等插件面板出来，过掉第一次使用的起名窗口。 */
    async open(url, { userName = '旅人', plugin = true } = {}) {
        const { page } = this;
        await page.goto(url);
        await page.waitForFunction(want => globalThis.SillyTavern?.getContext && document.querySelector(want ? '#memory_box_download' : '#third_party_extension_button'), plugin, { timeout: 60_000 });
        await page.waitForFunction(() => !document.querySelector('#preloader') || getComputedStyle(document.querySelector('#preloader')).display === 'none');
        const onboarding = page.locator('dialog[open] .onboarding');
        if (userName && await onboarding.waitFor({ timeout: 3000 }).then(() => true, () => false)) {
            await page.locator('dialog[open] textarea.popup-input').fill(userName);
            await page.locator('dialog[open] .popup-button-ok').click();
            await onboarding.waitFor({ state: 'detached' });
        }
        // 弹窗提示会自己消失，留个底
        await page.evaluate(() => {
            globalThis.__toasts = [];
            for (const kind of ['success', 'info', 'warning', 'error']) {
                const old = toastr[kind];
                toastr[kind] = (msg, title, opts) => { globalThis.__toasts.push({ kind, msg: String(msg), title: String(title ?? '') }); return old.call(toastr, msg, title, opts); };
            }
        });
        return this;
    }

    ctx(fn, arg) {
        return this.page.evaluate(`(async () => (${fn})(SillyTavern.getContext(), ${JSON.stringify(arg) ?? 'undefined'}))()`);
    }

    async toastsSince(n = 0) {
        return await this.page.evaluate(k => globalThis.__toasts.slice(k), n);
    }

    async drawer(id, open = true) {
        const { page } = this;
        const content = page.locator(`#${id} > .drawer-content`);
        const isOpen = await content.evaluate(e => e.classList.contains('openDrawer'));
        if (isOpen !== open) {
            await page.locator(`#${id} > .drawer-toggle`).click();
            await page.waitForFunction(([i, want]) => {
                const c = document.querySelector(`#${i} > .drawer-content`);
                return c.classList.contains('openDrawer') === want && !c.classList.contains('resizing');
            }, [id, open]);
            await page.waitForTimeout(250); // 抽屉滑动的动画
        }
    }

    /** 接上假模型：API 面板 → Chat Completion → Custom。 */
    async connect(modelUrl) {
        const { page } = this;
        await this.drawer('sys-settings-button');
        await page.locator('#main_api').selectOption('openai');
        await page.locator('#chat_completion_source').selectOption('custom');
        await page.locator('#custom_api_url_text').fill(modelUrl);
        await page.locator('#custom_model_id').fill('fake-model');
        await page.locator('#api_button_openai').click();
        await page.waitForFunction(() => SillyTavern.getContext().onlineStatus !== 'no_connection');
        await this.drawer('sys-settings-button', false);
    }

    // ---------- 角色 ----------

    /** 新建角色：点"新建"，填名字和开场白，点保存。返回 avatar 文件名。 */
    async createCharacter({ name, first, description = '编的测试角色。', png }) {
        const { page } = this;
        const before = await this.ctx(c => c.characters.map(x => x.avatar));
        await this.drawer('rightNavHolder');
        await page.locator('#rm_button_characters').click();
        await page.locator('#rm_button_create').click();
        await page.locator('#character_name_pole').fill(name);
        await page.locator('#description_textarea').fill(description);
        await page.locator('#firstmessage_textarea').fill(first);
        if (png) {
            await page.locator('#add_avatar_button').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png });
            const crop = page.locator('dialog[open] .popup-button-ok');
            if (await crop.waitFor({ timeout: 3000 }).then(() => true, () => false)) await crop.click();
        }
        await page.locator('#create_button_label').click();
        await page.waitForFunction(n => SillyTavern.getContext().characters.length > n, before.length);
        await this.idle();
        const avatar = await this.ctx((c, old) => c.characters.map(x => x.avatar).find(a => !old.includes(a)), before);
        await this.openCharacter(avatar);
        const got = await this.ctx(c => c.chat[0]?.mes);
        if (got !== first) throw new Error(`开场白没填进去：${got}`);
        return avatar;
    }

    /** 从角色列表里点开一个角色。 */
    async openCharacter(avatar) {
        const { page } = this;
        await this.drawer('rightNavHolder');
        await page.locator('#rm_button_characters').click();
        const id = await this.ctx((c, a) => c.characters.findIndex(x => x.avatar === a), avatar);
        if (id < 0) throw new Error(`列表里没有 ${avatar}`);
        await page.locator(`#rm_print_characters_block .character_select[data-chid="${id}"]`).click();
        await page.waitForFunction(i => String(SillyTavern.getContext().characterId) === String(i), id);
        await this.idle();
    }

    /** 删掉现在这个角色，勾上"连聊天一起删"。 */
    async deleteCurrentCharacter() {
        const { page } = this;
        const avatar = await this.ctx(c => c.characters[c.characterId].avatar);
        await this.drawer('rightNavHolder');
        await page.locator('#rm_button_selected_ch').click();
        await page.locator('#delete_button').click();
        await page.locator('dialog[open] #del_char_checkbox').check();
        await page.locator('dialog[open] .popup-button-ok').click();
        await page.waitForFunction(a => !SillyTavern.getContext().characters.some(x => x.avatar === a), avatar);
        await this.idle();
        return avatar;
    }

    // ---------- 聊天 ----------

    async send(text) {
        const { page } = this;
        const n = await this.ctx(c => c.chat.length);
        const box = page.locator('#send_textarea');
        for (let i = 0; i < 5; i++) { // 刚换完长聊天时，ST 可能把输入框清空一次
            await box.fill(text);
            await page.waitForTimeout(200);
            if (await box.inputValue() === text) break;
        }
        await page.locator('#send_but').click();
        await page.waitForFunction(want => SillyTavern.getContext().chat.length === want, n + 2, { timeout: 40_000 });
        await this.idle();
    }

    /** 点最后一条消息的"往右划"，再要一个回答。 */
    async swipe() {
        const { page } = this;
        const n = await this.ctx(c => c.chat.at(-1).swipes?.length ?? 1);
        await page.locator('#chat .last_mes .swipe_right').click();
        await page.waitForFunction(k => (SillyTavern.getContext().chat.at(-1).swipes?.length ?? 1) > k, n);
        await this.idle();
    }

    /** 选项菜单 → 开始新聊天。 */
    async newChat() {
        const { page } = this;
        const old = await this.ctx(c => c.getCurrentChatId());
        // ST 用"到毫秒"的时间给聊天起名，隔一下，免得撞名
        await page.locator('#options_button').click();
        await page.locator('#option_start_new_chat').click();
        await page.locator('dialog[open] .popup-button-ok').click();
        await page.waitForFunction(o => { const id = SillyTavern.getContext().getCurrentChatId(); return id && id !== o; }, old);
        await this.idle();
        return await this.ctx(c => c.getCurrentChatId());
    }

    /** 选项菜单 → 删除消息 → 从第 from 条开始往后全删。 */
    async deleteMessagesFrom(from) {
        const { page } = this;
        await page.locator('#options_button').click();
        await page.locator('#option_delete_mes').click();
        await page.locator(`#chat .mes[mesid="${from}"] .del_checkbox`).click();
        await page.locator('#dialogue_del_mes_ok').click();
        await page.waitForFunction(n => SillyTavern.getContext().chat.length === n, from);
        await this.idle();
    }

    /** 管理聊天文件 → 删掉一段。 */
    async deleteChat(chatName) {
        const { page } = this;
        await this.manageChat(chatName, async row => {
            await row.locator('.PastChat_cross').click();
            await page.locator('dialog[open] .popup-button-ok').click();
            await row.waitFor({ state: 'detached' });
        });
        await this.closeChatList();
    }

    async closeChatList() {
        const cross = this.page.locator('#select_chat_cross');
        if (await cross.isVisible()) {
            await cross.click();
            await cross.waitFor({ state: 'hidden' });
        }
        await this.idle();
    }

    /** 打开"管理聊天文件"，对其中一段做点什么。 */
    async manageChat(chatName, fn) {
        const { page } = this;
        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        await page.locator('#select_chat_div .select_chat_block').first().waitFor();
        const row = page.locator('#select_chat_div .select_chat_block_wrapper').filter({ has: page.getByText(chatName, { exact: true }) }).first();
        await fn(row);
        await this.idle();
    }

    async openChat(chatName) {
        // 聊天名先变、内容后到，要等 ST 说"聊天换好了"
        await this.ctx(c => { globalThis.__opened = null; c.eventSource.once(c.eventTypes.CHAT_CHANGED, id => { globalThis.__opened = id; }); });
        await this.manageChat(chatName, async row => {
            await row.locator('.select_chat_block_mes').click();
            await this.page.waitForFunction(n => globalThis.__opened === n, chatName);
        });
    }

    async renameChat(chatName, to) {
        const { page } = this;
        await this.manageChat(chatName, async row => {
            await row.locator('.renameChatButton').click();
            await page.locator('dialog[open] textarea.popup-input').fill(to);
            await page.locator('dialog[open] .popup-button-ok').click();
            await page.waitForFunction(o => SillyTavern.getContext().getCurrentChatId() !== o, chatName);
        });
        await page.waitForTimeout(800); // 改完名，ST 会把这个窗口再打开一次
        await this.closeChatList();
        return await this.ctx(c => c.getCurrentChatId());
    }

    /** 点"复制角色"。返回复制出来的那张的 avatar。 */
    async duplicateCharacter() {
        const { page } = this;
        const before = await this.ctx(c => c.characters.map(x => x.avatar));
        await this.drawer('rightNavHolder');
        await page.locator('#rm_button_selected_ch').click();
        await page.locator('#dupe_button').click();
        await page.locator('dialog[open] .popup-button-ok').click();
        await page.waitForFunction(n => SillyTavern.getContext().characters.length > n, before.length);
        await this.idle();
        return await this.ctx((c, old) => c.characters.map(x => x.avatar).find(a => !old.includes(a)), before);
    }

    /** 在 ST 自带"总结"扩展的框里自己写一份摘要。 */
    async writeStSummary(text) {
        await this.stSummary();
        await this.page.locator('#memory_contents').fill(text);
        await this.page.waitForTimeout(1500); // ST 过一秒才存
        await this.idle();
    }

    /** 等 ST 忙完：没在生成、没在存聊天、没有要写的。 */
    async idle() {
        const { page } = this;
        await page.waitForFunction(() => !document.body.dataset.generating);
        await page.waitForTimeout(300);
        await page.waitForLoadState('networkidle').catch(() => {});
    }

    /** 导入一张卡（角色列表上的"导入"按钮）。返回 avatar。 */
    async importCard(name, content) {
        const { page } = this;
        const before = await this.ctx(c => c.characters.map(x => x.avatar));
        await this.drawer('rightNavHolder');
        await page.locator('#rm_button_characters').click();
        await page.locator('#character_import_file').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(content) });
        await page.waitForFunction(n => SillyTavern.getContext().characters.length > n, before.length);
        await this.idle();
        return await this.ctx((c, old) => c.characters.map(x => x.avatar).find(a => !old.includes(a)), before);
    }

    /** 扩展面板 → 安装扩展程序。 */
    async installExtension(url, branch) {
        const { page } = this;
        await this.drawer('extensions-settings-button');
        await page.locator('#third_party_extension_button').click();
        await page.locator('dialog[open] textarea.popup-input').fill(url);
        if (branch) await page.locator('dialog[open] #extension_branch_name').fill(branch);
        await page.locator('dialog[open] .popup-button-ok').click();
        await page.locator('dialog[open] .popup-button-ok').getByText('Yes, install it').click(); // ST 对第三方扩展的提醒
    }

    // ---------- 记忆盒子面板 ----------

    async panel() {
        const { page } = this;
        await this.drawer('extensions-settings-button');
        const content = page.locator('.memory-box-panel .inline-drawer-content');
        if (!await content.isVisible()) await page.locator('.memory-box-panel .inline-drawer-toggle').click();
        await content.waitFor();
    }

    async message() {
        return await this.page.locator('#memory_box_msg').textContent();
    }

    /** 点面板里的一个按钮，等它干完（插件干活时会把按钮标成 disabled）。 */
    async press(id, { during, timeout = 60_000 } = {}) {
        const { page } = this;
        await this.panel();
        const from = await page.evaluate(() => globalThis.__toasts.length);
        await page.locator(`#${id}`).click();
        if (during) await during();
        await this.boxIdle(timeout);
        return { msg: await this.message(), toasts: (await this.toastsSince(from)).filter(t => t.title.startsWith('记忆盒子')) };
    }

    async boxIdle(timeout = 60_000) {
        await this.page.waitForTimeout(50);
        await this.page.waitForFunction(() => !document.querySelector('.memory-box-panel .menu_button.disabled'), null, { timeout });
    }

    /** 点"下载存档文件"，把下载到的 zip 存下来。 */
    async download(dir) {
        const waiting = this.page.waitForEvent('download', { timeout: 60_000 });
        const out = await this.press('memory_box_download');
        const dl = await waiting;
        const file = path.join(dir, `${Date.now()}-${dl.suggestedFilename()}`);
        await fs.mkdir(dir, { recursive: true });
        await dl.saveAs(file);
        return { ...out, file, name: dl.suggestedFilename() };
    }

    /** 点"整理摘要"。会弹出摘要，记下内容再关掉。 */
    async summarize({ confirm = true } = {}) {
        const { page } = this;
        let shown = null;
        const out = await this.press('memory_box_summarize', {
            during: async () => {
                const popup = page.locator('dialog[open]');
                for (;;) {
                    const state = await Promise.race([
                        popup.waitFor({ timeout: 60_000 }).then(() => 'popup'),
                        this.boxIdle().then(() => 'done'),
                    ]);
                    if (state === 'done') return;
                    const summary = popup.locator('.memory-box-summary');
                    if (await summary.count()) shown = await summary.textContent();
                    await popup.locator(shown !== null || confirm ? '.popup-button-ok' : '.popup-button-cancel').click();
                    await popup.waitFor({ state: 'detached' });
                    if (shown !== null) return;
                }
            },
        });
        return { ...out, shown };
    }

    /** 点"从文件唤醒"，在系统选文件的窗口里选 zip。 */
    async wakeFile(file, { choose } = {}) {
        const { page } = this;
        await this.panel();
        const from = await page.evaluate(() => globalThis.__toasts.length);
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#memory_box_wake_file').click();
        await (await chooser).setFiles(file);
        if (choose) {
            await page.locator('dialog[open] textarea.popup-input').fill(String(choose));
            await page.locator('dialog[open] .popup-button-ok').click();
        }
        await this.boxIdle();
        await this.idle();
        return { msg: await this.message(), toasts: (await this.toastsSince(from)).filter(t => t.title.startsWith('记忆盒子')) };
    }

    /** ST 自带"总结"扩展的框里现在写着什么。 */
    async stSummary() {
        const { page } = this;
        await this.drawer('extensions-settings-button');
        const box = page.locator('#memory_contents');
        if (!await box.isVisible()) await page.locator('#memory_settings .inline-drawer-toggle').first().click();
        await box.waitFor();
        return await box.inputValue();
    }

    /** 屏幕上现在是谁、哪一段、多少条。 */
    async now() {
        return await this.ctx(c => ({
            avatar: c.characters[c.characterId]?.avatar ?? null,
            name: c.characters[c.characterId]?.name ?? null,
            chat: c.getCurrentChatId() ?? null,
            messages: c.chat.length,
            texts: c.chat.map(m => m.mes),
        }));
    }
}

# Memory Box (记忆盒子) — SillyTavern extension (local simulation, v0.3)

> **DRAFT.** This is a translation of [`README.md`](README.md); if the two differ, the Chinese one is right.
> "Memory Box" is a placeholder: the English name has not been decided yet.
> The extension's interface is in Chinese only. Button names below are given as they appear on screen, with a translation.

> Renamed on 2026-11-23. It used to be called "魂器". The names inside the save format changed too, so old `.hunqi.zip` files and old folders left over from the 11-19 tests are not recognised by this version.

It solves one problem only: **what goes in can come back out.**

- **存档 (Save)**: puts the current character's card and **all of their original chat files** into the memory box
- **整理摘要 (Summarize)**: uses whatever model you are connected to right now to summarize the current chat
- **唤醒 (Wake)**: puts the character back into this SillyTavern and opens the chat you were last in

## Two ways to store

| | Memory box folder | Save file |
|---|---|---|
| When | Chrome / Edge on a computer, with ST opened over `https://` or `localhost` | Everything else: LAN addresses like `http://192.168.x.x`, Firefox, iPhone, mobile browsers |
| Saving | Click **存档 (Save)**. It writes straight into the folder (which can be a memory box USB drive) | Click **下载存档文件 (Download save file)**. You get a `.memory-box.zip` to keep on a USB drive or in cloud storage |
| Waking | Pick the character in the dropdown and click **唤醒 (Wake)**. After restarting the browser, the first click only asks for read/write permission again | Click **从文件唤醒 (Wake from file)** and choose that `.memory-box.zip` |
| Where summaries live | In the memory box folder | In the browser. They are packed into the save file when you download it |

A save file is simply the whole memory box folder zipped up, with exactly the same structure inside. Unzip it onto a USB drive and you have a memory box. The unzip tool that comes with your system can open it too.
The panel works out which way to use. When it can read and write folders, both sets of buttons are there.

You don't need any hardware. In USB drive mode, the memory box hardware is itself just a folder.

---

## Install

### With "Install extension" (for hosted ST and ST on your LAN)

1. Open the Extensions panel (the three-cubes icon in the top bar) and click **Install extension** at the top right (not the "Assets URL" box in the middle)
2. Paste `https://github.com/kiming010/hunqi-st` into the popup and install
3. Refresh the page. "记忆盒子（本地模拟）" shows up in the right-hand column of the Extensions panel
4. To update later: **Manage extensions** → find it and click update → refresh the page

If you want to use a memory box folder on a LAN http address: in Chrome, open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, enter your ST address (for example `http://192.168.1.10:8000`), set it to Enabled, and restart Chrome.

### Local ST

1. Copy the whole `memory-box-st` folder into ST's extensions directory. Either:
   - just for you: `SillyTavern/data/default-user/extensions/memory-box-st` (with multiple users, replace `default-user` with your user name)
   - for all users: `SillyTavern/public/scripts/extensions/third-party/memory-box-st`
2. Refresh the ST page
3. Open the Extensions panel (the three-cubes icon in the top bar). You should see "记忆盒子（本地模拟）"

## Try it out (use a test character; don't practise deleting on one you care about)

1. Make a new empty folder, for example "memory box test". In the panel click **选择记忆盒子文件夹 (Choose memory box folder)** and pick it
2. Open a test character (for example Seraphina, who comes with ST), chat a little, then click **存档 (Save)**
3. Look in the folder: under `characters/<a long ID>/` there are `card.png`, `chats/` and `character.json`. The chat files open in any text editor
4. Click **整理摘要 (Summarize)**. The summary pops up, and is stored in `summary/`
5. Delete this test character in ST, together with their chats
6. Pick them in the panel's dropdown and click **唤醒 (Wake)**. Check that the card is back, the number of messages is right, and the chat you were last in is open
7. To see whether the summary came back as well, open ST's own "Summarize" extension. It should show the summary from step 4

To try it with a save file: skip step 1; in step 2 click **下载存档文件 (Download save file)**; in step 6 click **从文件唤醒 (Wake from file)** and choose the `.memory-box.zip` you downloaded.

## Rules

- Original chats are never changed, not one byte. If nothing changed, nothing is rewritten
- If you deleted or edited messages in ST that had been saved before, the memory box first keeps the old version in `chats/_old/`, then saves the new one
- If you deleted a whole chat in ST, the copy in the memory box stays as it is. It is never deleted
- Waking only writes a chat back when the copy in the memory box is **more complete**. It never makes a chat in ST shorter, and never overwrites a chat in ST that has messages the save doesn't have
- Summaries are worked out from the original messages and never replace them. When put back into ST, a summary goes where ST's own Summarize extension looks for it (`extra.memory` on the second-to-last message). If a chat already has a summary from ST itself, it is left alone
- The memory box gives every character a fixed ID, written into the card at `data.extensions.memory_box.character_id`, because ST has no stable character ID of its own

## Not in this version

World info, presets, regex, sprites, group chats, encryption.

## What a memory box folder looks like

```
memory-box.json                               This is a memory box
characters/<character_id>/character.json      This character's list: name, message count and fingerprint of each chat, last open chat
characters/<character_id>/card.png            Character card (the PNG exported by ST)
characters/<character_id>/chats/*.jsonl       Original chats
characters/<character_id>/chats/_old/         Old versions, kept when saved messages were deleted or edited in ST
characters/<character_id>/summary/*.json      Summaries, and how far each one has got
```

## Development

- `lib.js`: the memory box itself. Knows nothing about ST, only about folders
- `index.js`: the panel and buttons in ST, in other words the "plug"
- Local tests: `npm test` (uses a real folder as the memory box, and covers saving, reading and placing summaries). Scripts that test against a real ST are in `e2e/`
- The ST interfaces were checked against the official source, release branch v1.19.0, and tested on a real 1.19.1

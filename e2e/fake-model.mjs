// 假模型：本地的 OpenAI 兼容接口，固定回话，不要密钥。
// 可以指定下一次怎么出错，用来试"整理到一半模型报错、断网"。
import http from 'node:http';

export const SUMMARY_MARK = '【假摘要】';

export async function startFakeModel() {
    const state = {
        requests: [], // 收到的每一次对话请求
        replies: 0,
        summaries: 0,
        // 整理摘要时怎么回：'ok' | 'error' | 'cut' | 'empty' | 'think'，或者一个函数 (第几次) => 上面之一
        summaryMode: 'ok',
    };

    const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const part of req) body += part;
        if (req.url.endsWith('/models')) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
        }
        if (!req.url.endsWith('/chat/completions')) {
            res.statusCode = 404;
            return res.end('{}');
        }

        const json = JSON.parse(body);
        const all = json.messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
        const isSummary = all.includes('你是一位记录员');
        state.requests.push({ isSummary, text: all, messages: json.messages });

        let content;
        if (isSummary) {
            state.summaries++;
            const mode = typeof state.summaryMode === 'function' ? state.summaryMode(state.summaries) : state.summaryMode;
            if (mode === 'error') {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: { message: '假模型故意报错' } }));
            }
            if (mode === 'cut') return req.socket.destroy(); // 连接直接断掉
            content = `${SUMMARY_MARK}第 ${state.summaries} 次整理：两个人在图书馆认识，约好下雪那天再见。她说过"我等你"。`;
            if (mode === 'empty') content = '';
            if (mode === 'think') content = `<think>先想一想，这段是模型自己的草稿</think>\n${content}`;
        } else {
            state.replies++;
            content = `假模型的第 ${state.replies} 句回话。*她抬起头* "嗯，我在听。" 🌙`;
        }

        const id = `chatcmpl-${state.requests.length}`;
        if (json.stream) {
            res.setHeader('Content-Type', 'text/event-stream');
            const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({
                id, object: 'chat.completion.chunk', model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`);
            send({ role: 'assistant', content: '' });
            for (const piece of content.match(/[\s\S]{1,8}/gu) ?? []) send({ content: piece });
            send({}, 'stop');
            return res.end('data: [DONE]\n\n');
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
            id, object: 'chat.completion', model: 'fake-model',
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
    });

    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return {
        state,
        url: `http://127.0.0.1:${server.address().port}/v1`,
        stop: () => new Promise(r => { server.closeAllConnections(); server.close(r); }),
    };
}

import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Map();
let nextSess = 1;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response to our permission request
  if (typeof msg.id === 'number' && !msg.method) {
    const waiter = sessions.get(`perm:${msg.id}`);
    if (waiter) {
      sessions.delete(`perm:${msg.id}`);
      waiter(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-codex-acp', version: '0.0.1-mock' },
      },
    });
    return;
  }

  if (method === 'quota/status') {
    send({
      jsonrpc: '2.0',
      id,
      result: { source: 'mock', remainingPercent: 95 },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = `mock-sess-${nextSess++}`;
    sessions.set(sessionId, { prompts: [], cancelled: false, mcp: params?.mcpServers?.[0] });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'mock-gpt-codex',
            options: [
              { value: 'mock-gpt-codex', name: 'Mock GPT Codex' },
              { value: 'mock-gpt-mini', name: 'Mock GPT Mini' },
            ],
          },
          {
            id: 'reasoning_effort',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/close') {
    sessions.delete(params?.sessionId);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    const st = sessions.get(params?.sessionId);
    if (st) {
      st.cancelled = true;
      st.mcpAbort?.abort();
    }
    return;
  }

  if (method === 'session/prompt') {
    const sessionId = params.sessionId;
    const st = sessions.get(sessionId);
    const text = params.prompt?.[0]?.text ?? '';
    st?.prompts.push(text);
    if (st) st.cancelled = false;

    if (/TRIGGER_(MCP|HANG|CODEX_USAGE)/.test(text)) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'usage_update', inputTokens: 800, outputTokens: 20, cachedReadTokens: 300,
      } } });
    }

    if (text.includes('TRIGGER_MCP')) {
      const mcpAbort = new AbortController();
      st.mcpAbort = mcpAbort;
      const headers = Object.fromEntries(st.mcp.headers.map(({ name, value }) => [name, value]));
      fetch(st.mcp.url, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: 'send_message', arguments: { agent: 'lead', message: 'hello' },
        } }),
        signal: mcpAbort.signal,
      }).then(async (res) => {
        if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
        const body = await res.json();
        if (text.includes('TRIGGER_MCP_IGNORE_CANCEL')) return;
        if (text.includes('TRIGGER_MCP_WAIT')) {
          const timer = setInterval(() => {
            if (st.cancelled) {
              clearInterval(timer);
              send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
            }
          }, 20);
          return;
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `mcp:${body.result.content[0].text}` },
        } } });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 800, outputTokens: 25 } } });
      }).catch((err) => {
        if (st.cancelled) send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        else send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
      });
      return;
    }

    if (text.includes('TRIGGER_PERM')) {
      const permId = 9001;
      new Promise((resolve) => {
        sessions.set(`perm:${permId}`, resolve);
        send({
          jsonrpc: '2.0',
          id: permId,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: 'tc-1', name: 'exec_command', kind: 'execute' },
            options: [
              { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
            ],
          },
        });
      }).then((permRes) => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `perm=${permRes?.outcome?.optionId ?? permRes?.outcome?.outcome}` },
            },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }

    if (text.includes('TRIGGER_HANG')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prompt-started' },
      } } });
      const timer = setInterval(() => {
        if (st?.cancelled) {
          clearInterval(timer);
          send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        }
      }, 20);
      return;
    }

    if (text.includes('TRIGGER_CRASH')) {
      process.exit(42);
      return;
    }

    if (text.includes('TRIGGER_CODEX_USAGE')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'codex-usage-reply' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'usage_update', used: 1200, size: 272000 },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            totalTokens: 1500,
            cachedWriteTokens: 50,
            outputTokens: 250,
            thoughtTokens: 100,
          },
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `echo(${st?.prompts.length}): ${text}` },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'usage_update', inputTokens: 10, outputTokens: 5 },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});

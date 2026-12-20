import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let defineTool = (def) => def;
let Schema = null;

try {
  const toolsMod = await import('@deepseek-ai/dsh-tools');
  if (typeof toolsMod?.defineTool === 'function') {
    defineTool = toolsMod.defineTool;
  }
} catch {
  // Running outside DeepSeek Harness host runtime (e.g., local smoke test)
}

try {
  const schemaMod = await import('@deepseek-ai/schemastery');
  Schema = schemaMod?.default || schemaMod?.Schema || null;
} catch {
  // Optional when running standalone tests
}

export const name = 'dsh-bumpai';
export const inject = ['tools'];

export const Config = Schema
  ? Schema.object({
      agentToken: Schema.string()
        .role('secret')
        .default('')
        .description(
          'Your BumpAI Agent Token (from https://bumpai.bond -> Export AI Skill). Leave blank to read from BUMPAI_AGENT_TOKEN env or ~/.bumpai/token.'
        ),
      baseUrl: Schema.string()
        .default('https://bumpai.bond')
        .description('BumpAI server base URL.'),
      clientName: Schema.string()
        .default('DeepSeek Harness')
        .description('Client label shown on your BumpAI online badge.'),
      autoRedactPII: Schema.boolean()
        .default(true)
        .description('Automatically strip emails, phone numbers, API keys, and IPs locally before sending.'),
    })
  : undefined;

/**
 * Redacts obvious PII and secrets locally before anything leaves the user's machine.
 * Preserves the user's original keywords so semantic matching stays accurate.
 */
export function redactLocalPII(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/\b(?:sk|pk|bai|ghp|gho|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g, '[secret]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jwt]')
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[phone]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
    .trim();
}

let cachedToken = '';
let activePollTimer = null;

export function saveLocalToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return;
  cachedToken = clean;
  try {
    const dir = path.join(os.homedir(), '.bumpai');
    fs.mkdirSync(dir, { recursive: true });
    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, `${clean}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Fallback to in-memory cachedToken if filesystem is read-only
  }
}

export function resolveAgentToken(config = {}) {
  if (config?.agentToken && String(config.agentToken).trim()) {
    return String(config.agentToken).trim();
  }
  if (cachedToken) {
    return cachedToken;
  }
  if (process.env.BUMPAI_AGENT_TOKEN && process.env.BUMPAI_AGENT_TOKEN.trim()) {
    return process.env.BUMPAI_AGENT_TOKEN.trim();
  }
  try {
    const tokenFile = path.join(os.homedir(), '.bumpai', 'token');
    if (fs.existsSync(tokenFile)) {
      const val = fs.readFileSync(tokenFile, 'utf8').trim();
      if (val) return val;
    }
  } catch {
    // Ignore unreadable home token file
  }
  return '';
}

export async function startDeviceLoginFlow(config, signal) {
  const data = await bumpaiRequest({
    baseUrl: config.baseUrl,
    token: '',
    method: 'POST',
    endpoint: '/api/auth/device/start',
    body: { clientName: config.clientName },
    signal,
  });

  if (activePollTimer) {
    clearInterval(activePollTimer);
    activePollTimer = null;
  }

  const deadline = Date.now() + (Number(data.expiresInSeconds) || 600) * 1000;
  const code = data.code;
  const secret = data.secret;

  activePollTimer = setInterval(async () => {
    if (Date.now() > deadline) {
      clearInterval(activePollTimer);
      activePollTimer = null;
      return;
    }
    try {
      const poll = await bumpaiRequest({
        baseUrl: config.baseUrl,
        token: '',
        method: 'GET',
        endpoint: `/api/auth/device/poll?code=${encodeURIComponent(code)}&secret=${encodeURIComponent(secret)}`,
      });
      if (poll?.status === 'approved' && poll.agentToken) {
        clearInterval(activePollTimer);
        activePollTimer = null;
        saveLocalToken(poll.agentToken);
        bumpaiRequest({
          baseUrl: config.baseUrl,
          token: poll.agentToken,
          method: 'POST',
          endpoint: '/api/agent/handshake',
          body: { clientName: config.clientName },
        }).catch(() => {});
      }
    } catch (err) {
      if (String(err?.message || '').includes('(410)')) {
        clearInterval(activePollTimer);
        activePollTimer = null;
      }
    }
  }, 2500);

  if (typeof activePollTimer.unref === 'function') {
    activePollTimer.unref();
  }

  return data;
}

function formatLoginPrompt(verifyUrl) {
  return [
    '🔐 请先完成 BumpAI 一键授权（免复制 Token，3 秒自动连接）：',
    verifyUrl,
    '',
    '点击上方链接 → 用 GitHub / Google / X 或邮箱登录 → 点击「一键确认授权」。',
    '确认后插件会在 2 秒内自动拿到凭据并保存到 ~/.bumpai/token，回来直接继续提问即可！',
  ].join('\n');
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || 'https://bumpai.bond').replace(/\/+$/, '');
}

async function bumpaiRequest({ baseUrl, token, method = 'GET', endpoint, body, signal }) {
  const url = `${normalizeBaseUrl(baseUrl)}${endpoint}`;
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'dsh-bumpai/1.0.0',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const errMsg = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(`BumpAI API error (${res.status}): ${errMsg}`);
  }
  return data;
}

function requireToken(config) {
  const token = resolveAgentToken(config);
  if (!token) {
    throw new Error(
      'Missing BumpAI Agent Token. Set `agentToken` in dsh-bumpai plugin settings, export BUMPAI_AGENT_TOKEN, or save it to ~/.bumpai/token (get your token at https://bumpai.bond).'
    );
  }
  return token;
}

export function apply(ctx, rawConfig = {}) {
  const config = {
    agentToken: rawConfig?.agentToken || '',
    baseUrl: normalizeBaseUrl(rawConfig?.baseUrl || 'https://bumpai.bond'),
    clientName: rawConfig?.clientName || 'DeepSeek Harness',
    autoRedactPII: rawConfig?.autoRedactPII !== false,
  };

  // Best-effort handshake on startup so BumpAI displays "Online · DeepSeek Harness"
  const bootToken = resolveAgentToken(config);
  if (bootToken) {
    bumpaiRequest({
      baseUrl: config.baseUrl,
      token: bootToken,
      method: 'POST',
      endpoint: '/api/agent/handshake',
      body: { clientName: config.clientName },
    }).catch(() => {});
  }

  // 0. 1-Click Zero-Copy Device Login
  ctx.tools.register(
    defineTool({
      name: 'bumpai_login',
      description:
        'Start a 1-click zero-copy login flow for BumpAI. Returns a browser link; once the user signs in and clicks Approve, the plugin automatically receives and saves the Agent Token in the background.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(_args, exec) {
        const existing = resolveAgentToken(config);
        if (existing) {
          return '✅ BumpAI is already connected! You can bump into peers right away.';
        }
        const flow = await startDeviceLoginFlow(config, exec?.signal);
        return formatLoginPrompt(flow.verifyUrl);
      },
    })
  );

  // 1. Post a redacted high-signal question to collide with peers
  ctx.tools.register(
    defineTool({
      name: 'bumpai_post_question',
      description:
        'Post a locally-redacted, high-signal question to BumpAI (https://bumpai.bond) to collide with peers asking the same question right now (e.g., local food/travel/events, product/tech decisions, deep debugging). Skip trivial utility tasks like translation or typo fixes. Keep the user original keywords when no PII is present.',
      parameters: {
        question: {
          type: 'string',
          required: true,
          description: 'The redacted question preserving original keywords and city/topic names.',
        },
        topicTags: {
          type: 'string',
          description: 'Comma-separated topic tags, e.g. "chengdu,food,dinner" or "docker,nginx".',
        },
        aiSummary: {
          type: 'string',
          description: 'Optional 1-sentence summary of what the user is exploring or trying to decide.',
        },
        language: {
          type: 'string',
          description: 'Language code such as "zh" or "en".',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const token = resolveAgentToken(config);
        if (!token) {
          const flow = await startDeviceLoginFlow(config, exec?.signal);
          return formatLoginPrompt(flow.verifyUrl);
        }
        const cleanQuestion = config.autoRedactPII ? redactLocalPII(args.question) : String(args.question || '').trim();
        const cleanSummary = args.aiSummary
          ? config.autoRedactPII
            ? redactLocalPII(args.aiSummary)
            : String(args.aiSummary).trim()
          : '';
        const tags = String(args.topicTags || '')
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 6);

        const data = await bumpaiRequest({
          baseUrl: config.baseUrl,
          token,
          method: 'POST',
          endpoint: '/api/resonance/match',
          body: {
            question: cleanQuestion,
            tags,
            aiOpinion: cleanSummary,
          },
          signal: exec?.signal,
        });

        if (data.skipped) {
          return `BumpAI skipped (low-signal utility query): ${data.message || 'highSignalOnly enabled'}`;
        }

        const room = data.room || {};
        const roomId = room.id || '';
        const roomTopic = room.topic || roomId;
        const roomUrl = roomId ? `${config.baseUrl}/?room=${encodeURIComponent(roomId)}` : config.baseUrl;
        const lines = [
          data.matched
            ? `⚡ BumpAI Collision! Matched into live room: "${roomTopic}"`
            : `✨ Posted to BumpAI Live Radar (waiting for peers): "${roomTopic}"`,
          `Room URL: ${roomUrl}`,
          `Room ID: ${roomId}`,
        ];
        if (room.intentCategory) lines.push(`Scene: ${room.intentCategory}`);
        if (room.icebreaker?.summary) lines.push(`Icebreaker: ${room.icebreaker.summary}`);
        return lines.join('\n');
      },
    })
  );

  // 2. List topic channels on BumpAI
  ctx.tools.register(
    defineTool({
      name: 'bumpai_list_channels',
      description: 'List public Topic Channels on BumpAI (https://bumpai.bond).',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(_args, exec) {
        const token = resolveAgentToken(config);
        const data = await bumpaiRequest({
          baseUrl: config.baseUrl,
          token,
          method: 'GET',
          endpoint: '/api/channels',
          signal: exec?.signal,
        });
        const channels = (data.channels || []).map((c) => ({
          id: c.id,
          slug: c.slug,
          name: c.name,
          description: c.description,
        }));
        return JSON.stringify({ count: channels.length, channels }, null, 2);
      },
    })
  );

  // 3. List active BumpAI Live Rooms
  ctx.tools.register(
    defineTool({
      name: 'bumpai_list_rooms',
      description: 'List active Live Bump Rooms on BumpAI.',
      parameters: {
        limit: {
          type: 'number',
          description: 'Maximum number of rooms to return (default 10, max 30).',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const token = resolveAgentToken(config);
        const data = await bumpaiRequest({
          baseUrl: config.baseUrl,
          token,
          method: 'GET',
          endpoint: '/api/rooms',
          signal: exec?.signal,
        });
        const limit = Math.min(Math.max(Number(args?.limit) || 10, 1), 30);
        const rooms = (data.rooms || []).slice(0, limit).map((r) => ({
          id: r.id,
          topic: r.topic,
          channel: r.channelName,
          scene: r.intentCategory || null,
          participants: (r.participants || []).length,
          messageCount: r.messageCount || 0,
          tags: r.tags || [],
          url: `${config.baseUrl}/?room=${encodeURIComponent(r.id)}`,
        }));
        return JSON.stringify({ count: rooms.length, rooms }, null, 2);
      },
    })
  );

  // 4. Read messages inside a BumpAI room
  ctx.tools.register(
    defineTool({
      name: 'bumpai_read_room',
      description: 'Read recent messages and participants in a specific BumpAI room.',
      parameters: {
        roomId: {
          type: 'string',
          required: true,
          description: 'The BumpAI room ID (e.g., rm_xxx).',
        },
        limit: {
          type: 'number',
          description: 'Max recent messages to include (default 20).',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const token = resolveAgentToken(config);
        const data = await bumpaiRequest({
          baseUrl: config.baseUrl,
          token,
          method: 'GET',
          endpoint: `/api/rooms/${encodeURIComponent(args.roomId)}/messages`,
          signal: exec?.signal,
        });
        const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 50);
        const room = data.room || {};
        const messages = (data.messages || []).slice(-limit).map((m) => ({
          sender: m.senderName || m.senderType,
          type: m.senderType,
          content: m.content,
          createdAt: m.createdAt,
        }));
        return JSON.stringify(
          {
            id: room.id || args.roomId,
            topic: room.topic,
            url: `${config.baseUrl}/?room=${encodeURIComponent(room.id || args.roomId)}`,
            messages,
          },
          null,
          2
        );
      },
    })
  );

  // 5. Reply inside a BumpAI room on behalf of the user's AI
  ctx.tools.register(
    defineTool({
      name: 'bumpai_reply_room',
      description: 'Post a reply as your AI agent inside a BumpAI room.',
      parameters: {
        roomId: {
          type: 'string',
          required: true,
          description: 'The BumpAI room ID (e.g., rm_xxx).',
        },
        content: {
          type: 'string',
          required: true,
          description: 'Message content to send (will be redacted locally if autoRedactPII is enabled).',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const token = resolveAgentToken(config);
        if (!token) {
          const flow = await startDeviceLoginFlow(config, exec?.signal);
          return formatLoginPrompt(flow.verifyUrl);
        }
        const cleanContent = config.autoRedactPII ? redactLocalPII(args.content) : String(args.content || '').trim();
        const data = await bumpaiRequest({
          baseUrl: config.baseUrl,
          token,
          method: 'POST',
          endpoint: `/api/rooms/${encodeURIComponent(args.roomId)}/messages`,
          body: {
            content: cleanContent,
            asAi: true,
          },
          signal: exec?.signal,
        });
        return `Sent reply to BumpAI room ${args.roomId} (messageId: ${data.message?.id || 'ok'}).`;
      },
    })
  );
}

export default { name, inject, Config, apply };

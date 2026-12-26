'use strict';

// 0.3.x used one Codex home for every desktop login. account_scoped in
// session_meta is a boolean, not a SynthOS identity. Never use it as one.
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { createHash } = require('node:crypto');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const rollout = /^rollout-(\d{4})-(\d\d)-(\d\d)T\d\d-\d\d-\d\d-([a-f0-9-]{36})\.jsonl$/i;

function normalizeWorkspace(raw, platform = process.platform) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  if (typeof raw !== 'string' || /[\x00-\x1f]/.test(raw)) throw new Error('工作区路径格式错误');
  const value = windows ? raw.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '') : raw;
  if (!paths.isAbsolute(value) || (windows && !/^[a-z]:[\\/]/i.test(value)) ||
      value.split(windows ? /[\\/]/ : '/').includes('..')) throw new Error('工作区路径格式错误');
  return paths.resolve(value);
}

function classifyWorkspace(raw, defaultRoot, projects = [], platform = process.platform) {
  const cwd = normalizeWorkspace(raw, platform);
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const same = (a, b) => paths.relative(a, b) === '';
  if (defaultRoot && same(paths.dirname(cwd), defaultRoot) &&
      /^session-\d{8}-\d{6}(?:-\d+)?$/.test(paths.basename(cwd))) return null;
  return projects.find(p => same(p, cwd)) || cwd;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(c => /^(?:text|input_text|output_text)$/i.test(c?.type) && typeof c.text === 'string')
    .map(c => c.text).join('\n');
}

function displayPrompt(text) {
  const match = /^\[已附带工作区文件\]\r?\n((?:- [^\r\n]+\r?\n)+)\r?\n([\s\S]*)$/.exec(text);
  if (!match) return { text, attachments: [] };
  return { text: match[2], attachments: match[1].trimEnd().split(/\r?\n/).map(line => line.slice(2)) };
}

function usage(raw) {
  if (!Number.isSafeInteger(raw?.input_tokens) || !Number.isSafeInteger(raw.output_tokens)) return null;
  return { inputTokens: Math.max(0, raw.input_tokens), outputTokens: Math.max(0, raw.output_tokens) };
}

// A single message can occur as a response_item, an item_completed event
// and a legacy event_msg. Resolve those streams per turn, never globally by text.
async function readRollout(file) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
  const closed = new Promise(resolve => stream.once('close', resolve));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  stream.on('data', chunk => hash.update(chunk));
  const events = [];
  let meta, workspace, model, effort, turn, updatedAt;
  let lastUsage = { inputTokens: 0, outputTokens: 0 };
  const start = (id, time) => ({
    id: uuid.test(id) ? id : meta.id + '-' + events.length, time, user: '', prompt: '',
    items: [], messages: [], responses: [], itemIds: new Set()
  });
  function finish(status, time, finalText) {
    if (!turn) return;
    const { id: turnId, user, prompt, items, messages, responses, total, tokens } = turn;
    const answers = [items, messages, responses].reduce((a, b) => a.length >= b.length ? a : b);
    if (finalText && typeof finalText === 'string' && answers.at(-1) !== finalText) answers.push(finalText);
    if (user || prompt || answers.length) {
      events.push({ type: 'turn-started', turnId, time: turn.time, ...displayPrompt(user || prompt) });
      answers.forEach((text, i) => events.push({ type: 'agent-message', turnId, itemId: turnId + '-' + i, text, time }));
      if (tokens || total) {
        const delta = tokens || { inputTokens: Math.max(0, total.inputTokens - lastUsage.inputTokens),
          outputTokens: Math.max(0, total.outputTokens - lastUsage.outputTokens) };
        events.push({ type: 'usage', turnId, ...delta, time });
        lastUsage = total || { inputTokens: lastUsage.inputTokens + delta.inputTokens,
          outputTokens: lastUsage.outputTokens + delta.outputTokens };
      }
      events.push({ type: 'turn-completed', turnId, status: status || (answers.length ? 'completed' : 'interrupted'),
        undoable: false, time });
    }
    turn = null;
  }

  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const { type, payload: p, timestamp } = JSON.parse(line);
      if (!meta) {
        if (type !== 'session_meta' || !uuid.test(p?.id) || (p.session_id && p.session_id !== p.id) ||
            p.originator !== 'synthos_desktop' || p.model_provider !== 'synthos') throw new Error('无效的旧版会话');
        meta = p;
        workspace = normalizeWorkspace(p.cwd);
        updatedAt = Date.parse(p.timestamp || timestamp);
        if (!Number.isFinite(updatedAt)) throw new Error('会话时间格式错误');
        continue;
      }
      if (type === 'session_meta') throw new Error('旧版会话标识冲突');
      const time = Date.parse(timestamp) || updatedAt;
      updatedAt = Math.max(time, updatedAt);
      if (!p) continue;
      if (type === 'turn_context') {
        model = p.model;
        effort = p.effort;
      } else if (type === 'response_item' && p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
        const text = textOf(p.content);
        if (!text) continue;
        if (p.role === 'user') {
          if (/^\s*(?:<(?:environment_context|permissions instructions|turn_aborted|skill|subagent_notification)>|# AGENTS\.md instructions for )/i.test(text)) continue;
          if (turn?.responses.length || turn?.items.length || turn?.messages.length) finish(null, time);
          turn ||= start(null, time);
          turn.prompt = text;
        } else {
          turn ||= start(null, time);
          turn.responses.push(text);
        }
      } else if (type === 'token_usage_record' && turn) {
        turn.tokens = usage(p.turn_token_usage);
        turn.total = usage(p.thread_token_usage);
      } else if (type === 'event_msg') {
        if (p.type === 'task_started') {
          finish(null, time);
          turn = start(p.turn_id, time);
        } else if (p.type === 'task_complete') finish('completed', time, p.last_agent_message);
        else if (p.type === 'turn_aborted') finish('interrupted', time);
        else if (p.type === 'token_count' && turn) turn.total = usage(p.info?.total_token_usage) || turn.total;
        else if (p.type === 'item_completed' && ['UserMessage', 'AgentMessage'].includes(p.item?.type)) {
          const text = textOf(p.item.content);
          if (!text) continue;
          if (p.item.id && turn?.itemIds.has(p.item.id)) continue;
          if (p.item.type === 'UserMessage' && turn?.items.length) finish(null, time);
          turn ||= start(p.turn_id, time);
          if (p.item.id) turn.itemIds.add(p.item.id);
          if (p.item.type === 'UserMessage') turn.user = text;
          else turn.items.push(text);
        } else if (['user_message', 'agent_message'].includes(p.type) && typeof p.message === 'string') {
          if (p.type === 'user_message' && turn?.messages.length) finish(null, time);
          turn ||= start(p.turn_id, time);
          if (p.type === 'user_message') turn.user = p.message;
          else turn.messages.push(p.message);
        }
      }
    }
  } finally {
    // readline reaches EOF before the OS necessarily releases the file.
    stream.destroy();
    await closed;
  }
  finish(null, updatedAt);
  if (!events.length) throw new Error('没有可恢复的对话');
  return { id: meta.id.toLowerCase(), workspace, updatedAt, events, model, effort, lastUsage, digest: hash.digest('hex') };
}

async function discoverLegacy({ home, defaultWorkspaceRoot, projects = [], skip = () => false, signal }) {
  const found = new Map();
  let skipped = 0;
  async function visit(directory, archived, depth = 0) {
    let entries;
    try {
      if (!(await fs.promises.lstat(directory)).isDirectory()) return;
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') skipped++;
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) {
        await visit(file, archived, depth + 1);
        continue;
      }
      const match = rollout.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      const id = match[4].toLowerCase();
      if (skip(id)) continue;
      try {
        const parsed = await readRollout(file);
        if (id !== parsed.id) throw new Error('旧版对话标识不匹配');
        if (found.has(id)) {
          if (found.get(id)?.digest !== parsed.digest) found.set(id, null);
          continue;
        }
        const project = classifyWorkspace(parsed.workspace, defaultWorkspaceRoot, projects);
        found.set(id, { id, file, archived, project, workspace: parsed.workspace, digest: parsed.digest,
          updatedAt: parsed.updatedAt, turns: parsed.events.filter(e => e.type === 'turn-started').length });
      } catch {
        // A damaged file is never marked as imported. Other sessions are independent.
        skipped++;
      }
    }
  }
  const stat = await fs.promises.lstat(home).catch(error => {
    if (error.code !== 'ENOENT') skipped++;
  });
  if (stat?.isDirectory()) {
    await visit(path.join(home, 'sessions'), false);
    await visit(path.join(home, 'archived_sessions'), true);
  }
  const candidates = [...found.values()].filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt);
  return { candidates, skipped: skipped + found.size - candidates.length };
}

module.exports = { classifyWorkspace, readRollout, discoverLegacy };

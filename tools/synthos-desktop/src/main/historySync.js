'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { readJson, saveJson } = require('./storage');
const { MODELS } = require('./policy');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const boundedTime = value => Number.isSafeInteger(value) && value > 0 && value < 1e13 ? value : 0;

async function eventsOf(directory, id) {
  // Only the signed-in profile's own event files. Do not follow links, inspect
  // workspaces, or discover unclaimed pre-account Codex rollouts.
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid thread');
  const folder = path.join(directory, id);
  const file = path.join(folder, 'events.json');
  try {
    if (!(await fs.promises.lstat(directory)).isDirectory() || !(await fs.promises.lstat(folder)).isDirectory()) {
      throw new Error('Invalid thread folder');
    }
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid event file');
    const events = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (!Array.isArray(events)) throw new Error('Invalid events');
    return events;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function transcript(row, events) {
  const messages = [];
  let turn = null, title = row.title || '桌面对话';
  function append(role, value, time) {
    // Split without cutting surrogate pairs. IDs are stable across retries, log
    // compaction and title changes. Never send an event, command, file or path.
    const text = value.replaceAll('\0', '');
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + 140000, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      messages.push({ id: digest([turn.id, turn.time, role, offset]), role, text: text.slice(offset, end), time });
      offset = end;
    }
  }
  for (const e of events) {
    if (e?.type === 'turn-started') {
      turn = e.turnId && !e.localAction ? { id: e.turnId, prompt: typeof e.text === 'string' ? e.text : '',
        time: boundedTime(e.time), answers: [] } : null;
      if (turn && !turn.prompt && e.attachments?.length) {
        if (title === String(e.attachments[0]).replace(/\s+/g, ' ').trim().slice(0, 56)) title = '文件任务';
        turn.prompt = '（附件保留在本机）';
      }
    } else if (turn && e?.turnId === turn.id) {
      if (e.type === 'agent-message' && typeof e.text === 'string') turn.answers.push(e.text);
      if (e.type === 'turn-completed') {
        if (row.textOnly && (e.status !== 'completed' || !turn.answers.length)) {
          turn = null;
          continue;
        }
        append('user', turn.prompt, turn.time);
        append('assistant', turn.answers.join('\n\n'), boundedTime(e.time) || turn.time);
        turn = null;
      }
    }
  }
  return { title: title.slice(0, 128), messages };
}

function pages(messages) {
  const result = [];
  let page = [], bytes = 0;
  for (const message of messages) {
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (page.length >= 50 || bytes + size > 980000) {
      result.push(page);
      page = [];
      bytes = 0;
    }
    page.push(message);
    bytes += size;
  }
  if (page.length || !result.length) result.push(page);
  return result;
}

function createHistorySync({ upload, onChange = () => {}, delayMs = 650, retryMs = 30000, intervalMs = 750 }) {
  let active;
  function stop() {
    if (!active) return;
    clearTimeout(active.timer);
    active.controller.abort();
    active = null;
  }
  function schedule(delay = delayMs) {
    const state = active;
    if (!state || state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (state !== active) return;
      if (state.job) state.again = true;
      else void flush();
    }, delay);
    state.timer.unref();
  }
  function start({ directory, email, rows }) {
    stop();
    active = { directory, email, rows, file: path.join(directory, 'history-sync.json'), controller: new AbortController() };
    schedule();
  }

  async function send(state, row, checkpoints) {
    const progress = checkpoints[row.id];
    const updatedAt = boundedTime(row.updatedAt);
    const stamp = digest([updatedAt, row.title, !!row.archived, !!row.pinned]);
    if (row.running || progress?.removed || progress?.stamp === stamp) return;
    const { title, messages } = transcript(row, await eventsOf(state.directory, row.id));
    if (active !== state || !messages.length) return;
    const after = progress?.last ? messages.findIndex(m => m.id === progress.last) + 1 : 0;
    const pending = pages(messages.slice(after));
    const model = /^[a-zA-Z0-9._:-]{1,100}$/.test(row.model || '') ? row.model : MODELS[0];
    const signal = state.controller.signal;
    let last = progress?.last;
    for (const batch of pending) {
      if (state.lastRequest && intervalMs) {
        const wait = intervalMs - (Date.now() - state.lastRequest);
        if (wait > 0) await pause(wait, undefined, { signal });
      }
      if (active !== state || !state.rows().some(r => r.id === row.id && !r.running)) return;
      state.lastRequest = Date.now();
      const result = await upload({ threadId: row.id, known: !!last, title, model, updatedAt,
        ...(row.textOnly ? { textOnly: true, effort: row.effort } : {}),
        archived: !!row.archived, pinned: !!row.pinned, messages: batch }, state.email, signal);
      if (active !== state) return;
      last = batch.at(-1)?.id || last;
      checkpoints[row.id] = result.removed ? { removed: true } : { last, stamp: batch === pending.at(-1) ? stamp : null };
      saveJson(state.file, checkpoints);
      if (result.changed || result.removed) onChange({ changed: true });
      if (result.removed) return;
    }
  }

  async function drain(state) {
    const checkpoints = readJson(state.file, {});
    const rows = state.rows().map(r => ({ ...r })).sort((a, b) => b.updatedAt - a.updatedAt);
    let failed = false;
    for (const row of rows) {
      if (state !== active) return;
      try { await send(state, row, checkpoints); }
      catch (error) {
        if (state !== active) return;
        failed = true;
        // Stop a backlog while offline or rate-limited. One damaged local
        // record must not prevent the others from being synchronized.
        if (error.retryLater) break;
      }
    }
    if (failed) schedule(retryMs);
    if (state === active && !!state.failed !== failed) {
      state.failed = failed;
      onChange({ failed });
    }
  }
  function flush() {
    const state = active;
    if (!state) return Promise.resolve();
    clearTimeout(state.timer);
    state.timer = null;
    if (!state.job) state.job = drain(state).catch(() => {
      if (state === active) { state.failed = true; onChange({ failed: true }); schedule(retryMs); }
    }).finally(() => {
      state.job = null;
      if (active === state && state.again) { state.again = false; schedule(); }
    });
    return state.job;
  }
  return { start, stop, schedule, flush };
}

module.exports = { createHistorySync };

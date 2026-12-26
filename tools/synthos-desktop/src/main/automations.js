'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { readJson, saveJson } = require('./storage');

const frequencies = ['once', 'hourly', 'daily', 'weekly'];
const HOUR = 3600000;

// Calendar days preserve local wall time through DST. Missed occurrences
// coalesce into one run when an already-running desktop resumes from sleep.
function nextTime(frequency, first, now) {
  if (!frequencies.includes(frequency)) throw new Error('无效的执行频率');
  if (frequency === 'once') return null;
  if (first > now) return first;
  if (frequency === 'hourly') return first + (Math.floor((now - first) / HOUR) + 1) * HOUR;
  const date = new Date(first);
  const days = frequency === 'daily' ? 1 : 7;
  const steps = Math.max(1, Math.floor((now - first) / (24 * HOUR * days)));
  date.setDate(date.getDate() + steps * days);
  while (date.getTime() <= now) date.setDate(date.getDate() + days);
  return date.getTime();
}

function createAutomations({ file, now = Date.now, run, onChange = () => {} }) {
  const data = readJson(file, { jobs: [], queue: [] });
  const { jobs, queue } = data;
  const running = new Set();
  let timer;
  const state = () => ({ jobs: jobs.map(job => ({ ...job, running: running.has(job.id) })),
    queue: queue.map(item => ({ ...item })) });
  function persist() {
    saveJson(file, data);
    onChange(state());
  }
  function get(id) {
    const job = jobs.find(j => j.id === id);
    if (!job) throw new Error('任务已不存在');
    return job;
  }
  function create({ name, prompt, project = null, frequency, at }) {
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new Error('请输入任务名称（最多 80 字）');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) throw new Error('请输入任务提示词（最多 16000 字）');
    if (project !== null && (typeof project !== 'string' || !path.isAbsolute(project))) throw new Error('无效的项目');
    if (!frequencies.includes(frequency)) throw new Error('无效的执行频率');
    if (!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime()) || at < now() - 60000) throw new Error('请选择将来的执行时间');
    const job = { id: randomUUID(), name: name.trim(), project, prompt: prompt.trim(), frequency, at, nextAt: at, paused: false };
    jobs.unshift(job);
    persist();
    return { ...job };
  }
  function pause(id, paused) {
    const job = get(id);
    if (typeof paused !== 'boolean') throw new Error('无效的任务状态');
    if (!paused && (!job.nextAt || job.nextAt < now())) {
      if (job.frequency === 'once') throw new Error('单次计划已过期，可选择立即运行');
      job.nextAt = nextTime(job.frequency, job.at, now());
    }
    job.paused = paused;
    persist();
  }
  function remove(id) {
    const job = get(id);
    jobs.splice(jobs.indexOf(job), 1);
    persist();
  }
  function dismiss(id) {
    const index = queue.findIndex(item => item.id === id);
    if (index >= 0) { queue.splice(index, 1); persist(); }
  }
  async function launch(job, scheduled) {
    if (running.has(job.id)) throw new Error('该任务正在运行');
    running.add(job.id);
    const start = now();
    if (scheduled) {
      job.nextAt = nextTime(job.frequency, job.at, start);
      job.paused = job.nextAt === null;
    }
    try {
      // Advance the deadline before the first model request, even on errors.
      persist();
      let result;
      try { result = await run({ ...job }); }
      catch (error) { result = { status: 'failed', summary: error.message || '执行失败' }; }
      queue.unshift({ id: randomUUID(), jobId: job.id, name: job.name, start, finished: now(),
        status: result.status, threadId: result.threadId, summary: String(result.summary || '请查看对话').slice(0, 1500) });
      queue.length = Math.min(200, queue.length);
    } finally {
      running.delete(job.id);
      persist();
    }
  }
  async function tick() {
    const due = jobs.filter(job => !job.paused && job.nextAt && job.nextAt <= now() && !running.has(job.id));
    await Promise.all(due.map(job => launch(job, true)));
  }
  async function runNow(id) {
    const job = get(id);
    return launch(job, false);
  }
  function start() {
    if (timer) return;
    // Starting a desktop is not consent to catch up on jobs missed while
    // the app was closed. A timer delayed by sleep coalesces missed ticks.
    let skipped = false;
    for (const job of jobs) {
      if (!job.paused && job.nextAt < now()) {
        job.nextAt = nextTime(job.frequency, job.at, now());
        job.paused = !job.nextAt;
        skipped = true;
      }
    }
    if (skipped) persist();
    const check = () => { void tick().catch(error => onChange({ ...state(), error: error.message })); };
    timer = setInterval(check, 15000);
    timer.unref();
    check();
  }
  function stop() { clearInterval(timer); timer = null; }
  return { state, create, pause, remove, dismiss, runNow, tick, start, stop };
}

module.exports = { createAutomations, nextTime };

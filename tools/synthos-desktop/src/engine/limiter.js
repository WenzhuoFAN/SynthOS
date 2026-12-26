'use strict';

function createLimiter({ maxConcurrent = 2, perMinute = 20, windowMs = 60000 } = {}) {
  if (![maxConcurrent, perMinute, windowMs].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('Limiter settings must be positive integers');
  }

  const queue = [];
  const started = [];
  let active = 0;
  let timer;

  function drain() {
    clearTimeout(timer);
    timer = undefined;
    const now = performance.now();
    while (started.length && now - started[0] >= windowMs) started.shift();

    while (queue.length && active < maxConcurrent && started.length < perMinute) {
      const { task, signal, abort, resolve, reject } = queue.shift();
      signal?.removeEventListener('abort', abort);
      active++;
      started.push(performance.now());
      Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return task();
      }).then(resolve, reject).finally(() => {
        active--;
        drain();
      });
    }

    if (queue.length && active < maxConcurrent && started.length >= perMinute) {
      timer = setTimeout(drain, Math.max(1, Math.ceil(started[0] + windowMs - performance.now())));
    }
  }

  function run(task, { signal } = {}) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const entry = { task, signal, resolve, reject, abort: () => {
        const index = queue.indexOf(entry);
        if (index !== -1) queue.splice(index, 1);
        reject(signal.reason);
        drain();
      } };
      signal?.addEventListener('abort', entry.abort, { once: true });
      queue.push(entry);
      drain();
    });
  }

  return { run };
}

module.exports = { createLimiter };

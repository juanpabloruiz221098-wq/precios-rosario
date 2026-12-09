/**
 * Lightweight per-host concurrency & spacing limiter.
 * Ensures we never overwhelm local Rosario supermarket servers (La Gallega, La Reina, Imán, Tyna)
 * during parallel searches, basket re-quotes, or background revalidations.
 */

const hostStates = new Map();

function getHostState(hostKey) {
  if (!hostStates.has(hostKey)) {
    hostStates.set(hostKey, {
      active: 0,
      lastStartAt: 0,
      queue: [],
    });
  }
  return hostStates.get(hostKey);
}

function extractHostKey(urlOrKey) {
  try {
    return new URL(urlOrKey).hostname.toLowerCase();
  } catch {
    return String(urlOrKey || 'default').toLowerCase();
  }
}

/**
 * Runs `taskFn` respecting max concurrency per host and a minimum delay between request starts.
 */
function withHostRateLimit(urlOrKey, taskFn, { maxConcurrent = 2, minSpacingMs = 150 } = {}) {
  const hostKey = extractHostKey(urlOrKey);
  const state = getHostState(hostKey);

  return new Promise((resolve, reject) => {
    const runNext = () => {
      if (state.active >= maxConcurrent || state.queue.length === 0) return;

      const now = Date.now();
      const waitMs = Math.max(0, state.lastStartAt + minSpacingMs - now);
      if (waitMs > 0) {
        setTimeout(runNext, waitMs);
        return;
      }

      const nextJob = state.queue.shift();
      state.active += 1;
      state.lastStartAt = Date.now();

      Promise.resolve()
        .then(() => nextJob.fn())
        .then(nextJob.resolve, nextJob.reject)
        .finally(() => {
          state.active = Math.max(0, state.active - 1);
          runNext();
        });
    };

    state.queue.push({ fn: taskFn, resolve, reject });
    runNext();
  });
}

module.exports = {
  withHostRateLimit,
};

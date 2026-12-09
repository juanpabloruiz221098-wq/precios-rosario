/**
 * Per-store Circuit Breaker + Adapter Health & Latency Telemetry.
 *
 * States:
 *  - CLOSED: normal live requests.
 *  - OPEN: skipped immediately (0ms) after `failureThreshold` consecutive failures or login redirects,
 *          falling back transparently until `cooldownMs` elapses.
 *  - HALF_OPEN: allows 1 probe request after cooldown; closes on success or re-opens on failure.
 */

const DEFAULT_FAILURE_THRESHOLD = 4;
const TRANSIENT_COOLDOWN_MS = 60 * 1000; // 60s auto-recovery for transient network/timeout/502 errors
const PERMANENT_COOLDOWN_MS = 30 * 60 * 1000; // 30 min for 404 / Login.asp gated sites
const MAX_LATENCY_SAMPLES = 50;

const circuits = new Map();
const cacheMetrics = {
  hits_fresh: 0,
  hits_stale_swr: 0,
  misses: 0,
  degraded_live: 0,
};

function getOrCreateState(storeName) {
  const key = String(storeName || 'unknown').trim();
  if (!circuits.has(key)) {
    circuits.set(key, {
      store_name: key,
      state: 'CLOSED',
      consecutive_failures: 0,
      empty_html_streak: 0,
      opened_at: null,
      cooldown_ms: TRANSIENT_COOLDOWN_MS,
      last_error: '',
      last_success_at: null,
      last_attempt_at: null,
      total_requests: 0,
      total_successes: 0,
      total_failures: 0,
      total_short_circuited: 0,
      latencies_ms: [],
    });
  }
  return circuits.get(key);
}

function canAttempt(storeName) {
  const st = getOrCreateState(storeName);
  if (st.state === 'CLOSED') {
    return { allowed: true, state: 'CLOSED' };
  }
  if (st.state === 'OPEN') {
    const elapsed = Date.now() - (st.opened_at || 0);
    if (elapsed >= st.cooldown_ms) {
      st.state = 'HALF_OPEN';
      return { allowed: true, state: 'HALF_OPEN' };
    }
    st.total_short_circuited += 1;
    const remainingSec = Math.ceil((st.cooldown_ms - elapsed) / 1000);
    return {
      allowed: false,
      state: 'OPEN',
      remaining_sec: remainingSec,
      last_error: st.last_error,
    };
  }
  // HALF_OPEN: allow probe
  return { allowed: true, state: 'HALF_OPEN' };
}

function recordSuccess(storeName, elapsedMs, { itemCount = 0, isHtml = false } = {}) {
  const st = getOrCreateState(storeName);
  const now = new Date().toISOString();
  st.total_requests += 1;
  st.total_successes += 1;
  st.consecutive_failures = 0;
  st.state = 'CLOSED';
  st.opened_at = null;
  st.last_error = '';
  st.last_success_at = now;
  st.last_attempt_at = now;

  if (isHtml) {
    st.empty_html_streak = itemCount === 0 ? st.empty_html_streak + 1 : 0;
  }

  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    st.latencies_ms.push(Math.round(elapsedMs));
    if (st.latencies_ms.length > MAX_LATENCY_SAMPLES) {
      st.latencies_ms.shift();
    }
  }
}

function recordFailure(storeName, reason, { permanentLike = false, elapsedMs = null } = {}) {
  const st = getOrCreateState(storeName);
  st.total_requests += 1;
  st.total_failures += 1;
  st.consecutive_failures += 1;
  st.last_error = String(reason || 'Error');
  st.last_attempt_at = new Date().toISOString();

  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    st.latencies_ms.push(Math.round(elapsedMs));
    if (st.latencies_ms.length > MAX_LATENCY_SAMPLES) {
      st.latencies_ms.shift();
    }
  }

  const threshold = permanentLike ? 2 : DEFAULT_FAILURE_THRESHOLD;
  if (st.state === 'HALF_OPEN' || st.consecutive_failures >= threshold) {
    st.state = 'OPEN';
    st.opened_at = Date.now();
    st.cooldown_ms = permanentLike ? PERMANENT_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS;
    console.warn(
      `[CIRCUIT-BREAKER][${storeName}] Circuito ABIERTO por ${Math.round(
        st.cooldown_ms / 60000
      )} min (${st.consecutive_failures} fallos seguidos: ${st.last_error})`
    );
  }
}

function recordCacheMetric(type) {
  if (type === 'fresh') cacheMetrics.hits_fresh += 1;
  else if (type === 'stale') cacheMetrics.hits_stale_swr += 1;
  else if (type === 'miss') cacheMetrics.misses += 1;
  else if (type === 'degraded') cacheMetrics.degraded_live += 1;
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.floor((p / 100) * sortedArr.length));
  return sortedArr[idx];
}

function getMetricsSnapshot() {
  const adapters = Array.from(circuits.values()).map((st) => {
    const sorted = [...st.latencies_ms].sort((a, b) => a - b);
    const successRate =
      st.total_requests > 0
        ? Math.round((st.total_successes / st.total_requests) * 100)
        : 100;
    const remainingCooldownSec =
      st.state === 'OPEN' && st.opened_at
        ? Math.max(0, Math.ceil((st.cooldown_ms - (Date.now() - st.opened_at)) / 1000))
        : 0;

    return {
      store_name: st.store_name,
      circuit_state: st.state,
      remaining_cooldown_sec: remainingCooldownSec,
      total_requests: st.total_requests,
      total_successes: st.total_successes,
      total_failures: st.total_failures,
      total_short_circuited: st.total_short_circuited,
      success_rate_pct: successRate,
      latency_p50_ms: percentile(sorted, 50),
      latency_p95_ms: percentile(sorted, 95),
      selector_alert: st.empty_html_streak >= 5,
      empty_html_streak: st.empty_html_streak,
      last_error: st.last_error,
      last_success_at: st.last_success_at,
    };
  });

  const totalCacheReads =
    cacheMetrics.hits_fresh + cacheMetrics.hits_stale_swr + cacheMetrics.misses;
  const cacheHitRatePct =
    totalCacheReads > 0
      ? Math.round(
          ((cacheMetrics.hits_fresh + cacheMetrics.hits_stale_swr) / totalCacheReads) * 100
        )
      : 0;

  return {
    generated_at: new Date().toISOString(),
    cache: {
      ...cacheMetrics,
      hit_rate_pct: cacheHitRatePct,
    },
    adapters,
    alerts: adapters
      .filter((a) => a.selector_alert || a.circuit_state === 'OPEN')
      .map((a) => ({
        store_name: a.store_name,
        type: a.selector_alert ? 'selector_broken' : 'circuit_open',
        message: a.selector_alert
          ? `${a.store_name} devolvió 0 tarjetas HTML en ${a.empty_html_streak} búsquedas seguidas (posible cambio de selectores).`
          : `${a.store_name} en circuito abierto (${a.last_error}). Reintento en ${a.remaining_cooldown_sec}s.`,
      })),
  };
}

function resetAllCircuits() {
  for (const st of circuits.values()) {
    st.state = 'CLOSED';
    st.consecutive_failures = 0;
    st.empty_html_streak = 0;
    st.opened_at = null;
    st.last_error = '';
  }
}

module.exports = {
  canAttempt,
  recordSuccess,
  recordFailure,
  recordCacheMetric,
  getMetricsSnapshot,
  resetAllCircuits,
};

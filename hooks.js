// magpie-quota-hook — Magpie async gateway request hook for Codex 5-hour quota awareness.
// Zero runtime dependencies. Runs in Magpie's Bun plugin host before routing.

const DEFAULT_MAGPIE_URL = 'http://127.0.0.1:3425';
const DEFAULT_QUOTA_CACHE_TTL_MS = 20_000;
const MODELS_CACHE_TTL_MS = 5 * 60_000;
const REMIND_MAX_INTERVAL_MS = 10 * 60_000;
const SESSION_MAX_ENTRIES = 500;
const SESSION_MAX_AGE_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 800;

const MARKER_ZH_PREFIX = '[Codex额度] ';
const MARKER_EN_PREFIX = '[CodexQuota] ';

// Bare model names known to come from Codex Desktop's catalog even when omitted from /v1/models.
// Only used when the request has no provider prefix and /v1/models does not assign the name elsewhere.
const FALLBACK_CODEX_BARE_MODELS = new Set([
  'codex-auto-review',
  'gpt-reserve',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
]);

// In-memory state (resets on host reload; never writes credentials or emails to disk).
const quotaCache = new Map(); // baseUrl -> { fetchedAt, snapshot }
const modelsCache = new Map(); // baseUrl -> { fetchedAt, codexIds: Set<string>, nonCodexIds: Set<string> }
const sessionState = new Map(); // sessionKey -> { remaining, label, reset5hAt, weekRemaining, weekLabel, reset7dAt, accountId, lastRemindedAt }

function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export function normalizeMagpieUrl(rawUrl, allowRemote = false) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return DEFAULT_MAGPIE_URL;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_MAGPIE_URL;
    if (!allowRemote && !isLoopbackHost(parsed.hostname)) return DEFAULT_MAGPIE_URL;
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return DEFAULT_MAGPIE_URL;
  }
}

export function resolveLang(options = {}) {
  const raw = String(options.lang || '').trim().toLowerCase();
  if (raw === 'en' || raw.startsWith('en-')) return 'en';
  if (raw === 'zh' || raw.startsWith('zh-')) return 'zh';
  return 'zh';
}

function parseRfc3339EpochSec(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function isFiveHourWindow(win) {
  if (!win || typeof win !== 'object') return false;
  if (win.text || win.balance != null) return false;
  const name = String(win.name || '').trim().toLowerCase();
  return name === '5 hours' || name === '5h' || /^5\s*(?:h|hour|hours)\b/.test(name);
}

function isSevenDayWindow(win) {
  if (!win || typeof win !== 'object') return false;
  if (win.text || win.balance != null) return false;
  const name = String(win.name || '').trim().toLowerCase();
  return name === '7 days' || name === '7d' || name === 'weekly' || name === 'week' || /^7\s*(?:d|day|days)\b/.test(name);
}

function parseWindowQuota(win) {
  if (!win) return { ok: false, remaining: null, used: null, resetAt: null };
  const resetAt = parseRfc3339EpochSec(win.resetsAt);
  if (win.unlimited) {
    return { ok: true, remaining: 100, used: 0, resetAt };
  }
  const rawRem = Number.isFinite(win.remaining)
    ? win.remaining
    : Number.isFinite(win.used)
      ? 100 - win.used
      : NaN;
  if (!Number.isFinite(rawRem)) {
    return { ok: false, remaining: null, used: null, resetAt: null };
  }
  const rem = Math.max(0, Math.min(100, Number(rawRem.toPrecision(12))));
  return {
    ok: true,
    remaining: rem,
    used: Number((100 - rem).toPrecision(12)),
    resetAt,
  };
}

// Produces an anonymous deterministic ID without keeping emails or raw usernames in memory.
function anonymizeAccountId(entry, index) {
  if (typeof entry?.pin === 'string' && entry.pin.trim()) return entry.pin.trim();
  return `codex/acct-${index + 1}`;
}

function pickEarliestReset(readable, field, now) {
  const futureResets = readable
    .map((item) => item[field])
    .filter((ts) => Number.isFinite(ts) && ts * 1000 > now);
  const pastResets = readable
    .map((item) => item[field])
    .filter((ts) => Number.isFinite(ts) && ts * 1000 <= now);
  let resetAt = null;
  if (futureResets.length) resetAt = Math.min(...futureResets);
  else if (pastResets.length) resetAt = Math.min(...pastResets);
  return { resetAt, hasExpired: pastResets.length > 0 };
}

export function normalizeMagpieQuotas(payload, now = Date.now()) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null;
  if (!list) throw new Error('No quota data in magpie response');

  const accounts = [];
  let codexIndex = 0;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (String(entry.provider || '').toLowerCase() !== 'codex') continue;
    if (entry.kind && String(entry.kind).toLowerCase() !== 'subscription') continue;
    const id = anonymizeAccountId(entry, codexIndex);
    codexIndex += 1;

    if (entry.error) {
      accounts.push({ id, ok: false, remaining: null, used: null, reset5hAt: null, weekOk: false, weekRemaining: null, reset7dAt: null });
      continue;
    }

    const windows = Array.isArray(entry.windows) ? entry.windows : [];
    const parsed5h = parseWindowQuota(windows.find(isFiveHourWindow));
    const parsed7d = parseWindowQuota(windows.find(isSevenDayWindow));

    accounts.push({
      id,
      ok: parsed5h.ok,
      remaining: parsed5h.remaining,
      used: parsed5h.used,
      reset5hAt: parsed5h.resetAt,
      weekOk: parsed7d.ok,
      weekRemaining: parsed7d.remaining,
      reset7dAt: parsed7d.resetAt,
    });
  }

  if (!accounts.length) throw new Error('No Codex subscription accounts in magpie quotas');
  const readable = accounts.filter((item) => item.ok);
  if (!readable.length) throw new Error('No readable Codex 5-hour quota in magpie response');

  const unknownCount = accounts.length - readable.length;
  const poolRemaining = readable.reduce((sum, item) => sum + item.remaining, 0) / readable.length;
  const used5h = Math.max(0, Math.min(100, Number((100 - poolRemaining).toPrecision(12))));
  const { resetAt: reset5hAt, hasExpired } = pickEarliestReset(readable, 'reset5hAt', now);

  const weekReadable = accounts.filter((item) => item.weekOk);
  let week = null;
  if (weekReadable.length > 0) {
    const weekPoolRemaining = weekReadable.reduce((sum, item) => sum + item.weekRemaining, 0) / weekReadable.length;
    const used7d = Math.max(0, Math.min(100, Number((100 - weekPoolRemaining).toPrecision(12))));
    const { resetAt: reset7dAt, hasExpired: weekHasExpired } = pickEarliestReset(weekReadable, 'reset7dAt', now);
    week = {
      used7d,
      window7dMins: 10080,
      reset7dAt,
      poolSize: accounts.length,
      readableCount: weekReadable.length,
      unknownCount: accounts.length - weekReadable.length,
      hasExpired: weekHasExpired,
    };
  }

  const sortedIds = accounts.map((item) => item.id).sort();
  const accountId = accounts.length === 1 ? accounts[0].id : `pool:${sortedIds.join(',')}`;

  return {
    checkedAt: now,
    used5h,
    window5hMins: 300,
    reset5hAt,
    accountId,
    poolSize: accounts.length,
    readableCount: readable.length,
    unknownCount,
    hasExpired,
    week,
  };
}

export function remaining(snapshot) {
  const raw = Math.max(0, Math.min(100, 100 - snapshot.used5h));
  return Number(raw.toPrecision(12));
}

export function weekRemaining(week) {
  const raw = Math.max(0, Math.min(100, 100 - week.used7d));
  return Number(raw.toPrecision(12));
}

// Truncates (never rounds up) to at most 2 decimal places so reported remaining never overstates.
export function formatPercent(value) {
  const clamped = Math.max(0, Math.min(100, Number(value.toPrecision(12))));
  const truncated = Math.floor(clamped * 100) / 100;
  return String(truncated);
}

export function quotaLabel(left, minutes, lang = 'zh', poolSize = 1) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  const ratio = (left * 3) / minutes;
  const softenCritical = poolSize >= 5 && (left * poolSize) / 100 >= 1;
  if (lang === 'en') {
    if (ratio <= 0.25) return softenCritical ? 'tight quota' : 'critical quota';
    if (ratio <= 0.5) return 'tight quota';
    if (left < 5) return '';
    if (ratio >= 4) return 'ample quota';
    if (ratio >= 2) return 'generous quota';
    return '';
  }
  if (ratio <= 0.25) return softenCritical ? '额度紧张' : '极度紧张';
  if (ratio <= 0.5) return '额度紧张';
  if (left < 5) return '';
  if (ratio >= 4) return '极度宽裕';
  if (ratio >= 2) return '额度宽裕';
  return '';
}

export function weeklyQuotaLabel(left, minutes, lang = 'zh', poolSize = 1) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  // Normalized remaining-ratio vs remaining time in a 7-day (10080-min) window.
  const ratio = (left * 100.8) / minutes;
  const softenCritical = poolSize >= 5 && (left * poolSize) / 100 >= 1;
  if (lang === 'en') {
    if (ratio <= 0.25) return softenCritical ? 'tight weekly quota' : 'critical weekly quota';
    if (ratio <= 0.5) return 'tight weekly quota';
    if (left < 5) return '';
    if (ratio >= 4) return 'ample weekly quota';
    return '';
  }
  if (ratio <= 0.25) return softenCritical ? '周额度紧张' : '周额度极度紧张';
  if (ratio <= 0.5) return '周额度紧张';
  if (left < 5) return '';
  if (ratio >= 4) return '周额度极度宽裕';
  return '';
}

export function countdown(minutes, lang = 'zh') {
  if (lang === 'en') {
    if (minutes < 1) return '<1m';
    const total = Math.ceil(minutes);
    if (total >= 1440) {
      const days = Math.floor(total / 1440);
      const hours = Math.floor((total % 1440) / 60);
      return hours ? `${days}d ${hours}h` : `${days}d`;
    }
    const hours = Math.floor(total / 60);
    const mins = total % 60;
    if (hours && mins) return `${hours}h ${mins}m`;
    if (hours) return `${hours}h`;
    return `${mins}m`;
  }
  if (minutes < 1) return '不到1分钟后';
  const total = Math.ceil(minutes);
  if (total >= 1440) {
    const days = Math.floor(total / 1440);
    const hours = Math.floor((total % 1440) / 60);
    return `${days}天${hours ? `${hours}小时` : ''}后`;
  }
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  return `${hours ? `${hours}小时` : ''}${mins ? `${mins}分钟` : ''}后`;
}

export function formatContext(left, minutes, label, lang = 'zh', snapshot = null) {
  const pct = formatPercent(left);
  const poolSize = Number.isInteger(snapshot?.poolSize) ? snapshot.poolSize : 1;
  const unknownCount = Number.isInteger(snapshot?.unknownCount) ? snapshot.unknownCount : 0;

  if (lang === 'en') {
    const scope = poolSize > 1
      ? unknownCount > 0
        ? ` (${poolSize} accounts, ${unknownCount} unknown)`
        : ` (${poolSize} accounts)`
      : '';
    const pctLabel = unknownCount > 0 ? '5h known remaining' : '5h quota remaining';
    if (minutes === null && left === 100 && unknownCount === 0) {
      const startText = poolSize > 1 ? 'windows start on first request' : 'window starts on first request';
      return `Codex ${pctLabel} ${pct}%${scope} | ${startText}`;
    }
    const resetWord = poolSize > 1 ? 'next reset in' : 'resets in';
    const base = `Codex ${pctLabel} ${pct}%${scope} | ${resetWord} ${countdown(minutes, 'en')}`;
    return label ? `${base} | ${label}` : base;
  }

  const scope = poolSize > 1
    ? unknownCount > 0
      ? `（${poolSize}个号中${unknownCount}个未知）`
      : `（${poolSize}个号合计）`
    : '';
  const pctLabel = unknownCount > 0 ? '5小时已知剩余' : '5小时额度剩余';
  if (minutes === null && left === 100 && unknownCount === 0) {
    return `${pctLabel} ${pct}%${scope}｜新窗口待触发`;
  }
  const resetWord = poolSize > 1 ? '最早' : '';
  const base = `${pctLabel} ${pct}%${scope}｜${resetWord}${countdown(minutes, 'zh')}重置`;
  return label ? `${base}｜${label}` : base;
}

function formatWeekSegment(week, lang = 'zh', now = Date.now()) {
  if (!week) return null;
  const left = weekRemaining(week);
  const pct = formatPercent(left);
  const poolSize = Number.isInteger(week.poolSize) ? week.poolSize : 1;
  const unknownCount = Number.isInteger(week.unknownCount) ? week.unknownCount : 0;
  const labelPoolSize = Number.isInteger(week.readableCount) ? week.readableCount : poolSize;

  const idleFullWindow = week.reset7dAt == null && left === 100 && unknownCount === 0;
  if (idleFullWindow) {
    if (lang === 'en') {
      const startText = poolSize > 1 ? 'windows start on first request' : 'starts on first request';
      return { text: `7d remaining ${pct}% (${startText})`, left, label: '', reset7dAt: null };
    }
    return { text: `周剩余 ${pct}%（新窗口待触发）`, left, label: '', reset7dAt: null };
  }

  const minutes = week.reset7dAt != null ? (week.reset7dAt * 1000 - now) / 60000 : NaN;
  if (!Number.isFinite(minutes) || minutes <= 0) return null;

  const label = weeklyQuotaLabel(left, minutes, lang, labelPoolSize);
  if (lang === 'en') {
    const pctLabel = unknownCount > 0 ? '7d known remaining' : '7d remaining';
    const resetWord = poolSize > 1 ? 'next reset in' : 'resets in';
    const parts = [];
    if (poolSize > 1 && unknownCount > 0) parts.push(`${poolSize} accounts, ${unknownCount} unknown`);
    parts.push(`${resetWord} ${countdown(minutes, 'en')}`);
    if (label) parts.push(label);
    return { text: `${pctLabel} ${pct}% (${parts.join(' | ')})`, left, label, reset7dAt: week.reset7dAt };
  }

  const pctLabel = unknownCount > 0 ? '周已知剩余' : '周剩余';
  const resetWord = poolSize > 1 ? '最早' : '';
  const parts = [];
  if (poolSize > 1 && unknownCount > 0) parts.push(`${poolSize}个号中${unknownCount}个未知`);
  parts.push(`${resetWord}${countdown(minutes, 'zh')}重置`);
  if (label) parts.push(label);
  return { text: `${pctLabel} ${pct}%（${parts.join('｜')}）`, left, label, reset7dAt: week.reset7dAt };
}

export function formatSnapshotLine(snapshot, lang = 'zh', now = Date.now()) {
  const left = remaining(snapshot);
  const weekPart = formatWeekSegment(snapshot.week, lang, now);
  const idleFullWindow = snapshot.reset5hAt == null && left === 100 && !(snapshot.unknownCount > 0);
  if (idleFullWindow) {
    const baseText = formatContext(left, null, '', lang, snapshot);
    const sep = lang === 'en' ? ' | ' : '｜';
    return {
      text: weekPart ? `${baseText}${sep}${weekPart.text}` : baseText,
      left,
      label: '',
      reset5hAt: null,
      weekLeft: weekPart ? weekPart.left : null,
      weekLabel: weekPart ? weekPart.label : '',
      reset7dAt: weekPart ? weekPart.reset7dAt : null,
    };
  }
  const minutes = snapshot.reset5hAt != null ? (snapshot.reset5hAt * 1000 - now) / 60000 : NaN;
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const labelPoolSize = Number.isInteger(snapshot.readableCount)
    ? snapshot.readableCount
    : Number.isInteger(snapshot.poolSize)
      ? snapshot.poolSize
      : 1;
  const label = quotaLabel(left, minutes, lang, labelPoolSize);
  const baseText = formatContext(left, minutes, label, lang, snapshot);
  const sep = lang === 'en' ? ' | ' : '｜';
  return {
    text: weekPart ? `${baseText}${sep}${weekPart.text}` : baseText,
    left,
    label,
    reset5hAt: snapshot.reset5hAt,
    weekLeft: weekPart ? weekPart.left : null,
    weekLabel: weekPart ? weekPart.label : '',
    reset7dAt: weekPart ? weekPart.reset7dAt : null,
  };
}

export function shouldRemind(previous, left, label, reset5hAt, accountId, now = Date.now(), maxIntervalMs = REMIND_MAX_INTERVAL_MS, week = null) {
  if (!previous || previous.remaining == null) return true;
  if (previous.label !== label || previous.reset5hAt !== reset5hAt) return true;
  if (accountId && previous.accountId && previous.accountId !== accountId) return true;
  if (now - previous.lastRemindedAt >= maxIntervalMs) return true;
  const threshold = left < 20 ? 1 : left < 50 ? 3 : 5;
  if (Math.abs(left - previous.remaining) >= threshold) return true;

  if (week && week.left != null) {
    if (previous.weekRemaining == null) return true;
    if (previous.weekLabel !== week.label || previous.reset7dAt !== week.reset7dAt) return true;
    const weekThreshold = week.left < 20 ? 1 : week.left < 50 ? 3 : 5;
    if (Math.abs(week.left - previous.weekRemaining) >= weekThreshold) return true;
  }
  return false;
}

function pruneSessions(now) {
  if (sessionState.size <= SESSION_MAX_ENTRIES) return;
  for (const [key, entry] of sessionState.entries()) {
    if (!entry || now - entry.lastRemindedAt > SESSION_MAX_AGE_MS) {
      sessionState.delete(key);
    }
  }
  while (sessionState.size > SESSION_MAX_ENTRIES) {
    const oldestKey = sessionState.keys().next().value;
    if (oldestKey === undefined) break;
    sessionState.delete(oldestKey);
  }
}

function makeSessionKey(ctx) {
  const agent = String(ctx?.caller?.agent || ctx?.agent || 'unknown').trim().toLowerCase();
  const session = String(ctx?.session || '').trim();
  const cwd = String(ctx?.cwd || '').trim();
  if (session) return `${agent}:${session}`;
  if (cwd) return `${agent}:cwd:${cwd}`;
  return `${agent}:default`;
}

export function isExplicitCodexModel(model) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return false;
  return raw.startsWith('codex/') || raw.startsWith('openai-codex/');
}

function buildHeaders(options = {}) {
  const headers = {};
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    headers.Authorization = `Bearer ${options.apiKey.trim()}`;
  }
  return headers;
}

function combineSignal(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parentSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

function matchCachedModel(raw, cached) {
  if (cached.codexIds.has(raw)) return true;
  if (!raw.includes('/') && !cached.nonCodexIds.has(raw) && FALLBACK_CODEX_BARE_MODELS.has(raw)) {
    return true;
  }
  return false;
}

export async function isCodexModel(model, baseUrl, options = {}, deps = {}) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return false;
  if (isExplicitCodexModel(raw)) return true;

  const now = (deps.now || Date.now)();
  const cached = modelsCache.get(baseUrl);
  if (cached && now - cached.fetchedAt < MODELS_CACHE_TTL_MS) {
    return matchCachedModel(raw, cached);
  }

  const fetchImpl = deps.fetch || fetch;
  try {
    const res = await fetchImpl(`${baseUrl}/v1/models`, {
      headers: buildHeaders(options),
      signal: combineSignal(deps.signal, FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const payload = await res.json();
    const list = Array.isArray(payload?.data) ? payload.data : [];
    const codexIds = new Set();
    const nonCodexIds = new Set();
    for (const item of list) {
      if (typeof item?.id !== 'string') continue;
      const ownedBy = String(item?.owned_by || '').trim().toLowerCase();
      const id = item.id.trim().toLowerCase();
      const slug = id.split('/').pop();
      if (ownedBy === 'codex') {
        codexIds.add(id);
        if (slug) codexIds.add(slug);
      } else if (ownedBy) {
        nonCodexIds.add(id);
        if (slug) nonCodexIds.add(slug);
      }
    }
    const nextCache = { fetchedAt: now, codexIds, nonCodexIds };
    modelsCache.set(baseUrl, nextCache);
    return matchCachedModel(raw, nextCache);
  } catch {
    return false;
  }
}

export async function getCodexQuota(baseUrl, options = {}, deps = {}) {
  const now = (deps.now || Date.now)();
  const ttlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
    ? options.cacheTtlMs
    : DEFAULT_QUOTA_CACHE_TTL_MS;
  const cached = quotaCache.get(baseUrl);
  if (cached && now - cached.fetchedAt < ttlMs && !cached.snapshot.hasExpired && !cached.snapshot.week?.hasExpired) {
    return cached.snapshot;
  }

  const fetchImpl = deps.fetch || fetch;
  const res = await fetchImpl(`${baseUrl}/v1/magpie/quotas?kept=1`, {
    headers: buildHeaders(options),
    signal: combineSignal(deps.signal, FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`magpie quota request failed (${res.status})`);
  const payload = await res.json();
  const snapshot = normalizeMagpieQuotas(payload, now);
  quotaCache.set(baseUrl, { fetchedAt: now, snapshot });
  return snapshot;
}

function appendTextToContent(content, noteText) {
  if (typeof content === 'string') {
    if (content.includes(MARKER_ZH_PREFIX) || content.includes(MARKER_EN_PREFIX)) return false;
    return `${content}\n\n${noteText}`;
  }
  if (Array.isArray(content)) {
    const already = content.some(
      (part) => part && typeof part.text === 'string' && (part.text.includes(MARKER_ZH_PREFIX) || part.text.includes(MARKER_EN_PREFIX)),
    );
    if (already) return false;
    content.push({ type: 'text', text: noteText });
    return content;
  }
  return false;
}

function findLastIndex(list, predicate) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (predicate(list[i])) return i;
  }
  return -1;
}

// Returns true when the request ends with a fresh user turn (not a pure tool-result continuation).
export function isUserTurn(body, protocol) {
  if (!body || typeof body !== 'object') return false;
  const proto = String(protocol || '').trim().toLowerCase();

  if (proto === 'chat') {
    if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
    const last = body.messages[body.messages.length - 1];
    return Boolean(last && last.role === 'user');
  }

  if (proto === 'anthropic') {
    if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
    const last = body.messages[body.messages.length - 1];
    if (!last || last.role !== 'user') return false;
    if (typeof last.content === 'string') return true;
    if (Array.isArray(last.content)) {
      return last.content.some((part) => part && typeof part === 'object' && part.type !== 'tool_result');
    }
    return false;
  }

  if (proto === 'responses') {
    if (typeof body.input === 'string') return true;
    if (!Array.isArray(body.input) || body.input.length === 0) return false;
    const last = body.input[body.input.length - 1];
    return Boolean(last && last.role === 'user');
  }

  if (proto === 'gemini') {
    if (!Array.isArray(body.contents) || body.contents.length === 0) return false;
    const last = body.contents[body.contents.length - 1];
    if (!last || (last.role && last.role !== 'user')) return false;
    if (!Array.isArray(last.parts) || last.parts.length === 0) return false;
    return last.parts.some((part) => part && typeof part === 'object' && !('functionResponse' in part));
  }

  return false;
}

// Appends the short quota note at the very tail of the request so earlier history and
// tool-result prefix caches stay intact. On fresh user turns, appends to the trailing user
// message; on pure tool-result continuations, appends after the latest tool output without
// mutating any earlier user message.
// Never modifies model, stream, tools, or tool_choice.
export function injectNote(body, protocol, noteText) {
  if (!body || typeof body !== 'object') return false;
  const proto = String(protocol || '').trim().toLowerCase();

  if (proto === 'chat') {
    if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
    const last = body.messages[body.messages.length - 1];
    if (last && last.role === 'user') {
      const updated = appendTextToContent(last.content, noteText);
      if (updated === false) return false;
      last.content = updated;
      return true;
    }
    body.messages.push({ role: 'user', content: noteText });
    return true;
  }

  if (proto === 'anthropic') {
    if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
    const last = body.messages[body.messages.length - 1];
    if (last && last.role === 'user') {
      const updated = appendTextToContent(last.content, noteText);
      if (updated === false) return false;
      last.content = updated;
      return true;
    }
    body.messages.push({ role: 'user', content: [{ type: 'text', text: noteText }] });
    return true;
  }

  if (proto === 'responses') {
    if (typeof body.input === 'string') {
      if (body.input.includes(MARKER_ZH_PREFIX) || body.input.includes(MARKER_EN_PREFIX)) return false;
      body.input = `${body.input}\n\n${noteText}`;
      return true;
    }
    if (!Array.isArray(body.input) || body.input.length === 0) return false;
    const last = body.input[body.input.length - 1];
    if (last && last.role === 'user') {
      if (typeof last.content === 'string') {
        if (last.content.includes(MARKER_ZH_PREFIX) || last.content.includes(MARKER_EN_PREFIX)) return false;
        last.content = `${last.content}\n\n${noteText}`;
        return true;
      }
      if (Array.isArray(last.content)) {
        const already = last.content.some(
          (part) => part && typeof part.text === 'string' && (part.text.includes(MARKER_ZH_PREFIX) || part.text.includes(MARKER_EN_PREFIX)),
        );
        if (already) return false;
        last.content.push({ type: 'input_text', text: noteText });
        return true;
      }
      return false;
    }
    body.input.push({ role: 'user', content: [{ type: 'input_text', text: noteText }] });
    return true;
  }

  if (proto === 'gemini') {
    if (!Array.isArray(body.contents) || body.contents.length === 0) return false;
    const last = body.contents[body.contents.length - 1];
    if (last && (last.role === 'user' || !last.role) && Array.isArray(last.parts)) {
      const already = last.parts.some(
        (part) => part && typeof part.text === 'string' && (part.text.includes(MARKER_ZH_PREFIX) || part.text.includes(MARKER_EN_PREFIX)),
      );
      if (already) return false;
      last.parts.push({ text: noteText });
      return true;
    }
    body.contents.push({ role: 'user', parts: [{ text: noteText }] });
    return true;
  }

  return false;
}

export function resetInternalState() {
  quotaCache.clear();
  modelsCache.clear();
  sessionState.clear();
}

function report(ctx, code, bytes = 0) {
  if (typeof ctx?.report === 'function') {
    try {
      ctx.report(code, bytes);
    } catch {
      // ignore report failures
    }
  }
}

export async function onRequest(body, ctx, deps = {}) {
  try {
    const options = ctx?.options && typeof ctx.options === 'object' ? ctx.options : {};
    const allowRemote = options.allowRemote === true;
    const baseUrl = normalizeMagpieUrl(options.magpieUrl, allowRemote);
    const model = ctx?.model || body?.model;

    const matched = await isCodexModel(model, baseUrl, options, {
      fetch: deps.fetch,
      now: deps.now,
      signal: ctx?.signal,
    });
    if (!matched) {
      report(ctx, 'skipped', 0);
      return undefined;
    }

    const now = (deps.now || Date.now)();
    let snapshot;
    try {
      snapshot = await getCodexQuota(baseUrl, options, {
        fetch: deps.fetch,
        now: deps.now,
        signal: ctx?.signal,
      });
    } catch {
      report(ctx, 'unavailable', 0);
      return undefined;
    }

    const lang = resolveLang(options);
    const formatted = formatSnapshotLine(snapshot, lang, now);
    if (!formatted) {
      report(ctx, 'empty', 0);
      return undefined;
    }

    const forceAlways = options.alwaysInject === true;
    const userTurn = isUserTurn(body, ctx?.protocol);
    const sessionKey = makeSessionKey(ctx);
    const previous = sessionState.get(sessionKey);
    const useThrottle = options.throttle === true;
    const minIntervalMs = Number.isFinite(options.remindIntervalMs) && options.remindIntervalMs >= 0
      ? options.remindIntervalMs
      : REMIND_MAX_INTERVAL_MS;
    const weekState = formatted.weekLeft != null
      ? { left: formatted.weekLeft, label: formatted.weekLabel, reset7dAt: formatted.reset7dAt }
      : null;

    // Fresh user turns inject every time (unless throttle: true).
    // Pure tool-result continuations tail-append only on meaningful quota/label/reset changes
    // or once per remindIntervalMs so long tool loops stay quiet while keeping prefix cache intact.
    const shouldCheckThrottle = !userTurn || useThrottle;
    if (!forceAlways && shouldCheckThrottle && !shouldRemind(previous, formatted.left, formatted.label, formatted.reset5hAt, snapshot.accountId, now, minIntervalMs, weekState)) {
      report(ctx, 'skipped', 0);
      return undefined;
    }

    const prefix = lang === 'en' ? MARKER_EN_PREFIX : MARKER_ZH_PREFIX;
    const noteText = `${prefix}${formatted.text}`;
    const injected = injectNote(body, ctx?.protocol, noteText);
    if (!injected) {
      report(ctx, 'invalid', 0);
      return undefined;
    }

    sessionState.set(sessionKey, {
      remaining: formatted.left,
      label: formatted.label,
      reset5hAt: formatted.reset5hAt,
      weekRemaining: formatted.weekLeft,
      weekLabel: formatted.weekLabel,
      reset7dAt: formatted.reset7dAt,
      accountId: snapshot.accountId,
      lastRemindedAt: now,
    });
    pruneSessions(now);

    const bytes = new TextEncoder().encode(noteText).byteLength;
    report(ctx, 'ready', bytes);
    return body;
  } catch {
    report(ctx, 'unavailable', 0);
    return undefined;
  }
}

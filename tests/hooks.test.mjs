import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMagpieQuotas,
  formatPercent,
  quotaLabel,
  weeklyQuotaLabel,
  countdown,
  formatSnapshotLine,
  isUserTurn,
  injectNote,
  onRequest,
  resetInternalState,
} from '../hooks.js';

const NOW = Date.parse('2026-12-20T16:00:00+08:00');
const TWO_HOURS_LATER = '2026-12-20T18:00:00+08:00';
const THREE_HOURS_LATER = '2026-12-20T19:00:00+08:00';

function makeMockFetch({ quotas, models, failQuotas = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/v1/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => models ?? {
          data: [
            { id: 'codex/gpt-6.3-astra', owned_by: 'codex' },
            { id: 'deepseek/deepseek-chat', owned_by: 'deepseek' },
          ],
        },
      };
    }
    if (String(url).includes('/v1/magpie/quotas')) {
      if (failQuotas) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => quotas };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  return { fetchImpl, calls };
}

function makeCtx(overrides = {}) {
  const reports = [];
  return {
    reports,
    ctx: {
      protocol: 'chat',
      model: 'codex/gpt-6.3-astra',
      stream: true,
      agent: 'dsh',
      caller: { agent: 'dsh', name: 'DeepSeek Harness', via: [] },
      session: 'sess-1',
      cwd: 'F:/work',
      options: { lang: 'zh', magpieUrl: 'http://127.0.0.1:3425' },
      report: (code, bytes) => reports.push({ code, bytes }),
      ...overrides,
    },
  };
}

test('formatPercent truncates without rounding up', () => {
  assert.equal(formatPercent(99.999), '99.99');
  assert.equal(formatPercent(19.659), '19.65');
  assert.equal(formatPercent(99.5), '99.5');
  assert.equal(formatPercent(100), '100');
  assert.equal(formatPercent(0), '0');
});

test('normalizeMagpieQuotas aggregates codex pool and never retains emails', () => {
  const payload = {
    data: [
      {
        provider: 'codex',
        kind: 'subscription',
        user: 'alice@example.com',
        pin: 'codex/aaa111',
        windows: [{ name: '5 hours', used: 1, remaining: 99, resetsAt: TWO_HOURS_LATER }],
      },
      {
        provider: 'codex',
        kind: 'subscription',
        user: 'bob@example.com',
        pin: 'codex/bbb222',
        windows: [{ name: '5 hours', used: 0, remaining: 100, resetsAt: THREE_HOURS_LATER }],
      },
      {
        provider: 'deepseek',
        kind: 'balance',
        balance: '¥4.88',
        windows: [],
      },
    ],
  };

  const snap = normalizeMagpieQuotas(payload, NOW);
  assert.equal(snap.poolSize, 2);
  assert.equal(snap.readableCount, 2);
  assert.equal(snap.unknownCount, 0);
  assert.equal(snap.used5h, 0.5);
  assert.equal(snap.reset5hAt, Math.floor(Date.parse(TWO_HOURS_LATER) / 1000));
  assert.equal(JSON.stringify(snap).includes('example.com'), false);

  const line = formatSnapshotLine(snap, 'zh', NOW);
  assert.equal(line.text, '5小时额度剩余 99.5%（2个号合计）｜最早2小时后重置｜额度宽裕');

  const lineEn = formatSnapshotLine(snap, 'en', NOW);
  assert.equal(lineEn.text, 'Codex 5h quota remaining 99.5% (2 accounts) | next reset in 2h | generous quota');
});

test('partial unknown pool accounts format correctly', () => {
  const payload = {
    data: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/aaa111',
        windows: [{ name: '5 hours', remaining: 60, resetsAt: TWO_HOURS_LATER }],
      },
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/bbb222',
        error: 'timeout',
        windows: [],
      },
    ],
  };
  const snap = normalizeMagpieQuotas(payload, NOW);
  const line = formatSnapshotLine(snap, 'zh', NOW);
  assert.equal(line.text, '5小时已知剩余 60%（2个号中1个未知）｜最早2小时后重置');
});

test('quotaLabel softens critical to tight when >= 5 accounts share >= 1 account worth of quota', () => {
  // ratio = (20 * 3) / 250 = 0.24 <= 0.25; 5 * 20% = 100% = 1 account worth
  assert.equal(quotaLabel(20, 250, 'zh', 1), '极度紧张');
  assert.equal(quotaLabel(20, 250, 'zh', 4), '极度紧张');
  assert.equal(quotaLabel(20, 250, 'zh', 5), '额度紧张');
  assert.equal(quotaLabel(20, 250, 'en', 5), 'tight quota');
  // 5 * 19% = 95% (< 1 account worth) stays critical
  assert.equal(quotaLabel(19, 250, 'zh', 5), '极度紧张');
});

test('weeklyQuotaLabel and countdown handle tight, critical, softened, ample, and multi-day formats', () => {
  assert.equal(countdown(6929, 'zh'), '4天19小时后');
  assert.equal(countdown(6929, 'en'), '4d 19h');
  assert.equal(countdown(2880, 'zh'), '2天后');
  assert.equal(countdown(2880, 'en'), '2d');
  assert.equal(countdown(120, 'zh'), '2小时后');

  // Healthy (78% left, ~4.8d = 6912m left -> ratio ~1.14) -> silent label
  assert.equal(weeklyQuotaLabel(78, 6912, 'zh', 2), '');
  // Tight (30% left, 6912m left -> ratio ~0.44 <= 0.5)
  assert.equal(weeklyQuotaLabel(30, 6912, 'zh', 1), '周额度紧张');
  assert.equal(weeklyQuotaLabel(30, 6912, 'en', 1), 'tight weekly quota');
  // Critical (10% left, 6912m left -> ratio ~0.15 <= 0.25)
  assert.equal(weeklyQuotaLabel(10, 6912, 'zh', 1), '周额度极度紧张');
  // Soften critical when >= 5 accounts share >= 1 account worth
  assert.equal(weeklyQuotaLabel(20, 9000, 'zh', 5), '周额度紧张');
  assert.equal(weeklyQuotaLabel(19, 9000, 'zh', 5), '周额度极度紧张');
  // Ample (60% left with 1d = 1440m left -> ratio ~4.2 >= 4)
  assert.equal(weeklyQuotaLabel(60, 1440, 'zh', 2), '周额度极度宽裕');
  assert.equal(weeklyQuotaLabel(60, 1440, 'en', 2), 'ample weekly quota');
  // Low balance guard: < 5% never labeled ample even minutes before reset
  assert.equal(weeklyQuotaLabel(4, 30, 'zh', 1), '');
});

test('normalizeMagpieQuotas and formatSnapshotLine include 7-day weekly quota on every user turn', () => {
  const reset7dHealthy = '2026-12-25T12:00:00+08:00'; // 4d 20h after NOW
  const payloadHealthy = {
    data: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/aaa111',
        windows: [
          { name: '5 hours', remaining: 93, resetsAt: TWO_HOURS_LATER },
          { name: '7 days', remaining: 73, resetsAt: reset7dHealthy },
        ],
      },
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/bbb222',
        windows: [
          { name: '5 hours', remaining: 98, resetsAt: THREE_HOURS_LATER },
          { name: '7 days', remaining: 83, resetsAt: reset7dHealthy },
        ],
      },
    ],
  };
  const snap = normalizeMagpieQuotas(payloadHealthy, NOW);
  assert.equal(snap.week.readableCount, 2);
  assert.equal(snap.week.unknownCount, 0);
  assert.equal(formatSnapshotLine(snap, 'zh', NOW).text, '5小时额度剩余 95.5%（2个号合计）｜最早2小时后重置｜额度宽裕｜周剩余 78%（最早4天20小时后重置）');
  assert.equal(formatSnapshotLine(snap, 'en', NOW).text, 'Codex 5h quota remaining 95.5% (2 accounts) | next reset in 2h | generous quota | 7d remaining 78% (next reset in 4d 20h)');

  // Tight weekly quota appends label
  const payloadTight = structuredClone(payloadHealthy);
  payloadTight.data[0].windows[1].remaining = 20;
  payloadTight.data[1].windows[1].remaining = 36;
  const snapTight = normalizeMagpieQuotas(payloadTight, NOW);
  assert.match(formatSnapshotLine(snapTight, 'zh', NOW).text, /｜周剩余 28%（最早4天20小时后重置｜周额度紧张）$/);

  // Ample weekly quota near reset appends label
  const reset7dSoon = '2026-12-21T16:00:00+08:00'; // 1d after NOW
  const payloadAmple = structuredClone(payloadHealthy);
  payloadAmple.data[0].windows[1] = { name: '7 days', remaining: 60, resetsAt: reset7dSoon };
  payloadAmple.data[1].windows[1] = { name: '7 days', remaining: 70, resetsAt: reset7dSoon };
  const snapAmple = normalizeMagpieQuotas(payloadAmple, NOW);
  assert.match(formatSnapshotLine(snapAmple, 'zh', NOW).text, /｜周剩余 65%（最早1天后重置｜周额度极度宽裕）$/);

  // Partial unknown on 7d window
  const payloadPartial = structuredClone(payloadHealthy);
  payloadPartial.data[1].windows = [{ name: '5 hours', remaining: 98, resetsAt: THREE_HOURS_LATER }];
  const snapPartial = normalizeMagpieQuotas(payloadPartial, NOW);
  assert.match(formatSnapshotLine(snapPartial, 'zh', NOW).text, /｜周已知剩余 73%（2个号中1个未知｜最早4天20小时后重置）$/);
});

test('injectNote handles chat, anthropic, responses, and gemini protocols safely', () => {
  const chatBody = {
    model: 'codex/gpt-6.3-astra',
    stream: true,
    messages: [
      { role: 'system', content: 'Keep cache stable.' },
      { role: 'user', content: 'Hello' },
    ],
  };
  assert.equal(injectNote(chatBody, 'chat', '[Codex额度] 5小时额度剩余 90%｜2小时后重置'), true);
  assert.equal(chatBody.messages[0].content, 'Keep cache stable.');
  assert.match(chatBody.messages[1].content, /Hello\n\n\[Codex额度\]/);
  assert.equal(injectNote(chatBody, 'chat', '[Codex额度] dup'), false);

  const anthropicBody = {
    model: 'codex/gpt-6.3-astra',
    system: 'Sys',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
  };
  assert.equal(injectNote(anthropicBody, 'anthropic', '[Codex额度] ok'), true);
  assert.equal(anthropicBody.system, 'Sys');
  assert.equal(anthropicBody.messages[0].content.length, 2);

  const responsesStrBody = { model: 'codex/gpt-6.3-astra', input: 'Run check' };
  assert.equal(injectNote(responsesStrBody, 'responses', '[Codex额度] ok'), true);
  assert.match(responsesStrBody.input, /Run check\n\n\[Codex额度\] ok/);

  const responsesArrBody = {
    model: 'codex/gpt-6.3-astra',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Ping' }] }],
  };
  assert.equal(injectNote(responsesArrBody, 'responses', '[Codex额度] ok'), true);
  assert.deepEqual(responsesArrBody.input[0].content[1], { type: 'input_text', text: '[Codex额度] ok' });

  const geminiBody = {
    contents: [{ role: 'user', parts: [{ text: 'Hey' }] }],
  };
  assert.equal(injectNote(geminiBody, 'gemini', '[Codex额度] ok'), true);
  assert.deepEqual(geminiBody.contents[0].parts[1], { text: '[Codex额度] ok' });
});

test('onRequest skips non-codex models without fetching quotas', async () => {
  resetInternalState();
  const mock = makeMockFetch({ quotas: { data: [] } });
  const { ctx, reports } = makeCtx({ model: 'deepseek/deepseek-chat' });
  const body = { model: 'deepseek/deepseek-chat', messages: [{ role: 'user', content: 'hi' }] };
  const result = await onRequest(body, ctx, { fetch: mock.fetchImpl, now: () => NOW });

  assert.equal(result, undefined);
  assert.deepEqual(reports, [{ code: 'skipped', bytes: 0 }]);
  assert.equal(mock.calls.some((u) => u.includes('/v1/magpie/quotas')), false);
});

test('onRequest resolves bare model id via /v1/models and injects on every user turn', async () => {
  resetInternalState();
  const quotas = {
    data: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/aaa111',
        windows: [{ name: '5 hours', remaining: 68, resetsAt: TWO_HOURS_LATER }],
      },
    ],
  };
  const mock = makeMockFetch({ quotas });

  const first = makeCtx({ model: 'gpt-6.3-astra', session: 's-1' });
  const body1 = { model: 'gpt-6.3-astra', stream: true, messages: [{ role: 'user', content: 'turn 1' }] };
  const out1 = await onRequest(body1, first.ctx, { fetch: mock.fetchImpl, now: () => NOW });
  assert.ok(out1);
  assert.equal(out1.model, 'gpt-6.3-astra');
  assert.equal(out1.stream, true);
  assert.match(out1.messages[0].content, /\[Codex额度\] 5小时额度剩余 68%｜2小时后重置/);
  assert.equal(first.reports[0].code, 'ready');

  // Same session, same quota 1 minute later on a fresh user turn -> still injected
  const second = makeCtx({ model: 'gpt-6.3-astra', session: 's-1' });
  const body2 = { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'turn 2' }] };
  const out2 = await onRequest(body2, second.ctx, { fetch: mock.fetchImpl, now: () => NOW + 60_000 });
  assert.ok(out2);
  assert.match(out2.messages[0].content, /\[Codex额度\] 5小时额度剩余 68%｜/);
  assert.equal(second.reports[0].code, 'ready');

  // Optional throttle=true restores session-level suppression for unchanged turns
  const throttled = makeCtx({
    model: 'gpt-6.3-astra',
    session: 's-1',
    options: { lang: 'zh', magpieUrl: 'http://127.0.0.1:3425', throttle: true },
  });
  const body3 = { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'turn 3' }] };
  const out3 = await onRequest(body3, throttled.ctx, { fetch: mock.fetchImpl, now: () => NOW + 60_000 });
  assert.equal(out3, undefined);
  assert.equal(throttled.reports[0].code, 'skipped');

  // With throttle=true after 10 minutes -> reminder re-fires
  const afterInterval = makeCtx({
    model: 'gpt-6.3-astra',
    session: 's-1',
    options: { lang: 'zh', magpieUrl: 'http://127.0.0.1:3425', throttle: true },
  });
  const body4 = { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'turn 4' }] };
  const out4 = await onRequest(body4, afterInterval.ctx, { fetch: mock.fetchImpl, now: () => NOW + 11 * 60_000 });
  assert.ok(out4);
  assert.equal(afterInterval.reports[0].code, 'ready');
});

test('injectNote tail-appends on pure tool-result continuations without mutating earlier messages', () => {
  // Chat: leaves old user + tool untouched, pushes trailing user message
  const chatTool = {
    messages: [
      { role: 'user', content: 'check files' },
      { role: 'assistant', tool_calls: [{ id: 'c1' }] },
      { role: 'tool', tool_call_id: 'c1', content: 'file contents' },
    ],
  };
  assert.equal(injectNote(chatTool, 'chat', '[Codex额度] ok'), true);
  assert.equal(chatTool.messages[0].content, 'check files');
  assert.equal(chatTool.messages[2].content, 'file contents');
  assert.deepEqual(chatTool.messages[3], { role: 'user', content: '[Codex额度] ok' });
  assert.equal(injectNote(chatTool, 'chat', '[Codex额度] dup'), false);

  // Anthropic: keeps tool_result first and appends text block at end of trailing user message
  const anthropicTool = {
    messages: [
      { role: 'user', content: 'old question' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'res' }] },
    ],
  };
  assert.equal(injectNote(anthropicTool, 'anthropic', '[Codex额度] ok'), true);
  assert.equal(anthropicTool.messages[0].content, 'old question');
  assert.deepEqual(anthropicTool.messages[1].content, [
    { type: 'tool_result', tool_use_id: 't1', content: 'res' },
    { type: 'text', text: '[Codex额度] ok' },
  ]);
  assert.equal(injectNote(anthropicTool, 'anthropic', '[Codex额度] dup'), false);

  // Responses: leaves old user + function_call_output untouched, pushes trailing user item
  const responsesTool = {
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'run' }] },
      { type: 'function_call_output', call_id: 'c1', output: 'done' },
    ],
  };
  assert.equal(injectNote(responsesTool, 'responses', '[Codex额度] ok'), true);
  assert.equal(responsesTool.input[0].content.length, 1);
  assert.equal(responsesTool.input[1].output, 'done');
  assert.deepEqual(responsesTool.input[2], { role: 'user', content: [{ type: 'input_text', text: '[Codex额度] ok' }] });
  assert.equal(injectNote(responsesTool, 'responses', '[Codex额度] dup'), false);

  // Gemini: keeps functionResponse first and appends text part
  const geminiTool = {
    contents: [
      { role: 'user', parts: [{ text: 'old' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'fn', response: { ok: true } } }] },
    ],
  };
  assert.equal(injectNote(geminiTool, 'gemini', '[Codex额度] ok'), true);
  assert.equal(geminiTool.contents[0].parts.length, 1);
  assert.deepEqual(geminiTool.contents[1].parts, [
    { functionResponse: { name: 'fn', response: { ok: true } } },
    { text: '[Codex额度] ok' },
  ]);
  assert.equal(injectNote(geminiTool, 'gemini', '[Codex额度] dup'), false);
});

test('isUserTurn and onRequest tail-append on pure tool-result continuations only when quota changes or interval elapses', async () => {
  // Protocol checks
  assert.equal(isUserTurn({ messages: [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'ok' }] }, 'chat'), false);
  assert.equal(isUserTurn({ messages: [{ role: 'user', content: 'hi' }] }, 'chat'), true);

  assert.equal(isUserTurn({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }] }, 'anthropic'), false);
  assert.equal(isUserTurn({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'ok' }, { type: 'text', text: 'next' }] }] }, 'anthropic'), true);

  assert.equal(isUserTurn({ input: [{ role: 'user', content: 'hi' }, { type: 'function_call_output', output: 'ok' }] }, 'responses'), false);
  assert.equal(isUserTurn({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }, 'responses'), true);

  assert.equal(isUserTurn({ contents: [{ role: 'user', parts: [{ functionResponse: { name: 'fn' } }] }] }, 'gemini'), false);
  assert.equal(isUserTurn({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'gemini'), true);

  resetInternalState();
  const quotas = {
    data: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/aaa111',
        windows: [{ name: '5 hours', remaining: 82, resetsAt: TWO_HOURS_LATER }],
      },
    ],
  };
  const mock = makeMockFetch({ quotas });

  const toolBody = {
    model: 'codex/gpt-6.3-astra',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'check files' }] },
      { type: 'function_call_output', call_id: 'c1', output: 'done' },
    ],
  };
  // First seen on a tool continuation -> tail-appends without mutating input[0]
  const firstTool = makeCtx({ protocol: 'responses', model: 'codex/gpt-6.3-astra', session: 't-1' });
  const outFirst = await onRequest(structuredClone(toolBody), firstTool.ctx, { fetch: mock.fetchImpl, now: () => NOW });
  assert.ok(outFirst);
  assert.equal(outFirst.input[0].content.length, 1);
  assert.equal(outFirst.input[1].output, 'done');
  assert.equal(outFirst.input[2].role, 'user');
  assert.match(outFirst.input[2].content[0].text, /\[Codex额度\] 5小时额度剩余 82%/);
  assert.equal(firstTool.reports[0].code, 'ready');

  // Unchanged quota 1 min later on tool continuation -> skipped to avoid noise
  const skipped = makeCtx({ protocol: 'responses', model: 'codex/gpt-6.3-astra', session: 't-1' });
  const outSkip = await onRequest(structuredClone(toolBody), skipped.ctx, { fetch: mock.fetchImpl, now: () => NOW + 60_000 });
  assert.equal(outSkip, undefined);
  assert.deepEqual(skipped.reports, [{ code: 'skipped', bytes: 0 }]);

  // After 10 min interval elapses -> tail-appends again
  const afterInterval = makeCtx({ protocol: 'responses', model: 'codex/gpt-6.3-astra', session: 't-1' });
  const outAfter = await onRequest(structuredClone(toolBody), afterInterval.ctx, { fetch: mock.fetchImpl, now: () => NOW + 11 * 60_000 });
  assert.ok(outAfter);
  assert.equal(outAfter.input.length, 3);
  assert.equal(afterInterval.reports[0].code, 'ready');

  // alwaysInject: true bypasses throttle on tool continuations
  const forced = makeCtx({
    protocol: 'responses',
    model: 'codex/gpt-6.3-astra',
    session: 't-1',
    options: { lang: 'zh', magpieUrl: 'http://127.0.0.1:3425', alwaysInject: true },
  });
  const outForce = await onRequest(structuredClone(toolBody), forced.ctx, { fetch: mock.fetchImpl, now: () => NOW + 12 * 60_000 });
  assert.ok(outForce);
  assert.equal(outForce.input.length, 3);
  assert.equal(forced.reports[0].code, 'ready');
});

test('onRequest fails open when magpie quota endpoint fails', async () => {
  resetInternalState();
  const mock = makeMockFetch({ failQuotas: true });
  const { ctx, reports } = makeCtx({ model: 'codex/gpt-6.3-astra' });
  const body = { model: 'codex/gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }] };
  const res = await onRequest(body, ctx, { fetch: mock.fetchImpl, now: () => NOW });

  assert.equal(res, undefined);
  assert.deepEqual(reports, [{ code: 'unavailable', bytes: 0 }]);
});

test('onRequest matches fallback Codex bare names only when not owned by another provider', async () => {
  resetInternalState();
  const quotas = {
    data: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/aaa111',
        windows: [{ name: '5 hours', remaining: 75, resetsAt: TWO_HOURS_LATER }],
      },
    ],
  };

  // Fallback bare name omitted from /v1/models -> matched
  const mock1 = makeMockFetch({
    quotas,
    models: {
      data: [
        { id: 'codex/gpt-6.3-astra', owned_by: 'codex' },
        { id: 'openai/gpt-reserve', owned_by: 'openai' },
      ],
    },
  });
  const a = makeCtx({ model: 'gpt-5.6-sol', session: 'fb-1' });
  const outA = await onRequest({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] }, a.ctx, {
    fetch: mock1.fetchImpl,
    now: () => NOW,
  });
  assert.ok(outA);
  assert.match(outA.messages[0].content, /\[Codex额度\] 5小时额度剩余 75%/);

  // Same bare name claimed by a non-codex provider in /v1/models -> skipped
  const b = makeCtx({ model: 'gpt-reserve', session: 'fb-2' });
  const outB = await onRequest({ model: 'gpt-reserve', messages: [{ role: 'user', content: 'hi' }] }, b.ctx, {
    fetch: mock1.fetchImpl,
    now: () => NOW,
  });
  assert.equal(outB, undefined);
  assert.equal(b.reports[0].code, 'skipped');

  // Explicit non-codex prefix -> skipped even for fallback name
  const c = makeCtx({ model: 'openai/gpt-5.6-sol', session: 'fb-3' });
  const outC = await onRequest({ model: 'openai/gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] }, c.ctx, {
    fetch: mock1.fetchImpl,
    now: () => NOW,
  });
  assert.equal(outC, undefined);
  assert.equal(c.reports[0].code, 'skipped');

  // codex-auto-review bare name omitted from /v1/models -> matched
  const d = makeCtx({ model: 'codex-auto-review', session: 'fb-4' });
  const outD = await onRequest({ model: 'codex-auto-review', messages: [{ role: 'user', content: 'review' }] }, d.ctx, {
    fetch: mock1.fetchImpl,
    now: () => NOW,
  });
  assert.ok(outD);
  assert.equal(d.reports[0].code, 'ready');
});

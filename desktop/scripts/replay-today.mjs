// HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs [frame-directory]
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';
const { create_briefing_state, get_briefing_inbox, record_briefing_check } =
  await tsImport('../../src/runtime/briefings.ts', import.meta.url);

export function createToday(session_ref) {
  const now_ms = Date.UTC(2026, 6, 1, 16, 30);
  const notice = id => ({ id, kind: 'update', title: `观察有进展 ${id}`, created_at_ms: now_ms - 1000 });
  const settings = { enabled: false, morning: '08:30', evening: '20:30', weekly_day: 7,
    quiet_start: '23:00', quiet_end: '07:00', utc_offset: 480 };
  const item = { session_ref, kind: 'approval', title: '盘中观察 · 待确认', detail: '回到原会话核对最新提案和适用范围' };
  const data = { revision: 3, proactive_supported: true, settings, checked_at_ms: null, now_ms, through: 40,
    notices: [notice(41), notice(40)], items: [item], more: false };
  const posts = [];
  let reads = 0, status = 200, hold, release;
  async function request(req, send) {
    if (req.method === 'GET') {
      reads++;
      const snapshot = structuredClone(data);
      if (hold) {
        hold = false;
        await new Promise(resolve => { release = resolve; });
      }
      return send(snapshot, status);
    }
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const bytes of req) body += bytes;
    const change = JSON.parse(body);
    posts.push(change);
    if (change.action === 'feedback') {
      assert.deepEqual(change, { action: 'feedback', id: 43, feedback: 'useful' });
      data.notices[0].feedback = change.feedback;
    } else if (change.action === 'configure') {
      assert.equal(change.revision, data.revision);
      data.revision++;
      data.settings = change.settings;
      data.checked_at_ms = change.settings.enabled || change.settings.proactive ? now_ms - 91_000 : null;
    } else {
      assert.deepEqual(change, { action: 'read', through: 41 });
      data.through = change.through;
      data.notices.unshift(notice(42)); // A newer arrival must remain unread.
    }
    return send(data);
  }
  async function run(inspect, until, trading) {
    const click = name => inspect('button,' + name, 'wait,300');
    await until(() => reads > 0, 'closed Personal entry polls');
    await inspect('wait,250', 'shot,today-entry');
    await click('personal-today');
    await inspect('shot,today-off', 'resize,740,635', 'wait,250', 'shot,today-narrow');
    await click('today-refresh');
    assert.deepEqual(posts, []);
    await click('today-toggle');
    assert.deepEqual(posts[0], { action: 'configure', revision: 3, settings: { ...settings, enabled: true } });
    await inspect('shot,today-quiet');
    await click('today-edit');
    await inspect('shot,today-editor');
    const edit = (i, text) => inspect('button,today-field-' + i, 'key,cmd-a', 'commit,' + text, 'wait,100');
    await edit(0, '24:01');
    await click('today-save');
    assert.equal(posts.length, 1);
    for (const [i, value] of ['09:03', '19:51', '22:05', '06:10', '1', '-210'].entries()) await edit(i, value);
    await inspect('shot,today-edited');
    await click('today-save');
    assert.deepEqual(posts[1], { action: 'configure', revision: 4, settings: { enabled: true, morning: '09:03',
      evening: '19:51', quiet_start: '22:05', quiet_end: '06:10', weekly_day: 1, utc_offset: -210 } });
    await click('today-close');
    await click('personal-today');
    await inspect('shot,today-reopened');
    await click('today-read');
    assert.equal(data.through, 41);
    await inspect('shot,today-newer');
    await click('today-notices');
    await click('today-notices');
    await click('today-toggle');
    assert.deepEqual(posts[3], { action: 'configure', revision: 5, settings: { ...posts[1].settings, enabled: false } });
    data.through = 42;
    await click('today-refresh');
    await inspect('no-button,today-read');
    data.items = [];
    await click('today-source-0');
    assert.equal((await inspect('no-button,today-source-0', 'shot,today-revoked')).active_scope, 'general');
    data.items = [item];
    await click('today-refresh');
    hold = true;
    await click('today-source-0');
    assert(release);
    await click('today-close');
    await click('personal-today');
    release();
    assert.equal((await inspect('wait,400')).active_scope, 'general');
    await click('today-edit');
    await click('today-proactive');
    await click('today-updates');
    await click('today-quiet-important');
    await inspect('shot,today-quiet-importance');
    await click('today-save');
    assert.equal(posts[4].settings.enabled, false);
    assert.equal(posts[4].settings.proactive, true);
    assert.equal(posts[4].settings.updates, false);
    assert.equal(posts[4].settings.quiet_important, true);
    assert.equal(posts[4].settings.system, undefined);
    data.notices = [{ ...notice(44), title: "重要变化 · 请核对", summary: item.title, source_index: 0, feedback_available: true }];
    await click('today-refresh');
    await inspect('shot,today-important-only');
    data.items = [];
    data.notices[0] = { ...notice(44), summary: "历史通知 · 原始来源无法复核", feedback_available: false };
    await click('today-refresh');
    await inspect('no-button,today-check-44', 'no-button,today-useful-44', 'shot,today-proactive-revoked');
    await click('today-edit');
    await click('today-proactive');
    await click('today-save');
    assert.equal(posts[5].settings.enabled, false);
    assert.equal(posts[5].settings.proactive, false);
    assert.equal(data.checked_at_ms, null);
    const state = create_briefing_state();
    state.latest = 42;
    state.settings.enabled = true;
    state.settings.weekly_day = 3;
    data.settings = state.settings;
    data.items = [item];
    const at = Date.UTC(2026, 6, 1, 0, 30);
    record_briefing_check(state, at - 1000, [null], data);
    record_briefing_check(state, at, [null], data);
    const morning = get_briefing_inbox(state, data, [null]).notices;
    assert.match(morning[0].summary, /盘中观察.*\n账户观察缺失或不完整/);
    const review = { ...item, kind: 'review', title: '盘中观察 · 轮次已结束', detail: '2026-07-01T11:00:00Z · 回看原计划与实际执行' };
    const events = [null, 'a'.repeat(64)];
    data.checked_at_ms = now_ms;
    data.items = [item, review];
    record_briefing_check(state, at + 12 * 3600000, events, data);
    const daily = get_briefing_inbox(state, data, events).notices;
    for (const kind of ['evening', 'weekly', 'update']) {
      const notice = daily.find(n => n.kind === kind);
      assert.match(notice.summary, /来源 2 · 盘中观察 · 轮次已结束/);
      data.notices = [notice];
      await click('today-refresh');
      await inspect('shot,today-' + kind);
    }
    data.items = [item];
    data.notices = morning;
    await click('today-refresh');
    await inspect('shot,today-brief');
    await click('today-useful-43');
    assert.equal(data.through, 42);
    assert.equal(data.notices[0].feedback, 'useful');
    assert.equal(data.notices[0].feedback_revision, undefined);
    await inspect('no-button,today-undo-feedback-43', 'shot,today-feedback');
    status = 403;
    await click('today-refresh');
    await inspect('no-button,today-check-43', 'no-button,today-useful-43', 'shot,today-denied');
    status = 200;
    await click('today-refresh');
    await click('today-check-43');
    await until(s => s.active_scope === trading, 'approved source');
    await inspect('no-button,personal-today', 'no-button,today-close', 'shot,today-source');
    await inspect('button,toggle-sidebar', 'wait,380');
    await click('personal-session');
    await until(s => s.ready && s.active_scope === 'general', 'return to Personal');
    status = 404;
    await click('personal-today');
    await inspect('no-button,today-toggle', 'shot,today-legacy');
    await click('today-close');
    await click('personal-overview');
    await until(s => s.overview?.[0]?.includes('Core 不支持'), 'legacy account overview');
    assert.equal(posts.length, 7);
    console.log(JSON.stringify({ reads, posts, scope: 'general' }));
  }
  return { request, run };
}

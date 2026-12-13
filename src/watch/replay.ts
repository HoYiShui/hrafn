import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import { get_mark_facts_at } from "../context/mark.js";
import { refuse_session_command, type replay_mark, type SessionInput } from "../contracts/session.js";
import { observation } from "../contracts/watch.js";
import { trigger_watch, watch_row } from "./events.js";
import { applicable } from "./lifecycle.js";

type Replay = z.infer<typeof replay_mark>;
function get_replay_snapshot({ as_of_ms, text, fills = [] }: Replay) {
  const seen = new Map<string, string>();
  const net: Record<string, string> = {};
  for (const fill of fills) {
    if (fill.event_at_ms >= as_of_ms || fill.acquired_at_ms > as_of_ms) continue;
    if (fill.acquired_at_ms < fill.event_at_ms) throw new Error("Invalid observation time");
    const id = `${fill.market}:${fill.trade_id}`;
    const identity = `${fill.event_at_ms}:${fill.delta}`;
    if (seen.has(id)) {
      if (seen.get(id) !== identity) throw new Error("Conflicting replay fills");
      continue;
    }
    seen.set(id, identity);
    net[fill.market] = new Finance(net[fill.market] ?? "0").plus(fill.delta).toFixed();
  }
  return { ...get_mark_facts_at(text, as_of_ms), net, fill_count: seen.size,
    coverage: "仅合成回放。未列出的仓位、权益、保证金和实际执行未知。" };
}

export function replay_session_mark(db: DatabaseSync, input: SessionInput, replay: Replay) {
  const { session_ref, now, input_ref } = input;
  const later_replay = db.prepare(`SELECT 1 FROM context_records WHERE session_id=? AND kind='observation'
    AND source='mark_replay' AND account_id IS NULL AND observed_at>? LIMIT 1`).get(session_ref, replay.as_of_ms);
  if (later_replay) return refuse_session_command("replay_cutoff_regressed",
    "此会话已有更晚的历史回放截点。请新建空白会话，按截点顺序回放。");
  let snapshot;
  try { snapshot = get_replay_snapshot(replay); } catch {
    return refuse_session_command("invalid_replay", "请检查合成行情、成交身份和取得时间。");
  }
  const record_ref = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,'observation',?,?,'mark_replay',1,?,1,?,?)`)
    .run(record_ref, session_ref, JSON.stringify({ input_ref }), JSON.stringify(snapshot), snapshot.as_of_ms, now);
  const { hour, previous_utc_day_low: prior, reclaimed_previous_low: reclaim } = snapshot.BTC;
  let triggered = 0;
  if (hour.kind === "known" && prior.kind === "known" && reclaim.kind === "known" && reclaim.value) {
    const bar = hour.value;
    const matching = db.prepare(`SELECT * FROM watches w WHERE session_id=? AND status='active' AND kind='observation'
      AND json_extract(intent_json,'$.trigger.kind')='mark_replay'
      AND ${applicable} AND NOT EXISTS (
        SELECT 1 FROM inbox_events e WHERE e.source='core:follow' AND json_extract(e.payload_json,'$.watch_ref')=w.id
          AND json_extract(e.payload_json,'$.close_at_ms')>=?)`).all(session_ref, bar.close_at_ms);
    for (const row of matching) {
      const watch = watch_row.parse(row);
      const { purpose } = observation.parse(JSON.parse(watch.intent_json));
      const notice = [`历史合成回放，非实时监测。Backpack BTC Mark 小时线，截至 ${new Date(snapshot.as_of_ms).toISOString()}。`,
        `低点 ${bar.low}，收盘 ${bar.close}，较低点回升 ${bar.rebound_percent}%，收回前一 UTC 日低点 ${prior.value.low}。`,
        `小时线下破后收回，仅为部分迹象。观察用途「${purpose}」。是否继续讨论？`,
        "日线尚未确认，关键流动性位置待核实。成交量、主动买入、盘口、清算及 ADL 未知。"].join("\n");
      trigger_watch(db, watch, now, notice, { source: { record_ref, revision: 1 }, as_of_ms: snapshot.as_of_ms,
        close_at_ms: bar.close_at_ms, acquired_at_ms: bar.visible_at_ms, monitoring: false }, { kind: "continue", due: null });
      triggered++;
    }
  }
  return { state: "replayed" as const, text: `已保存合成 Mark 回放 ${record_ref}，产生 ${triggered} 条回放提醒。无实时监测。`,
    record_ref, snapshot, triggered };
}

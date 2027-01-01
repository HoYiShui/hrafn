use super::*;
use crate::annotation::{AgentSource, Annotation, Drawings, Instrument, Price};
use uuid::Uuid;

const M15: i64 = 900_000;
fn bar(i: i64) -> Candle {
    let close = (i + 1) as f64;
    Candle {
        time_ms: i * M15,
        open: close,
        high: close + 1.,
        low: close - 1.,
        close,
        volume: 2.,
    }
}
fn open(bar: &Candle) -> i64 {
    bar.time_ms
}

#[test]
fn repairs_preserve_other_slots_and_late_warmup_cannot_replace_or_extend() {
    let mut series = vec![bar(1), bar(3), bar(4)];
    assert_eq!(
        missing_windows(0, 6 * M15, M15, series.iter().map(open)),
        [(0, M15), (2 * M15, 3 * M15), (5 * M15, 6 * M15)]
    );
    let corrected = Candle {
        close: 30.,
        ..bar(3)
    };
    let page = vec![bar(2), corrected];
    assert!(merge_candle_slots(&mut series, page.clone(), open));
    assert!(!merge_candle_slots(&mut series, page, open));
    assert_eq!(
        apply_candle_warmup(
            &mut series,
            vec![bar(0), bar(3), bar(5)],
            M15,
            5 * M15,
            open
        ),
        1
    );
    assert_eq!(series, [bar(0), bar(1), bar(2), corrected, bar(4)]);
    assert!(missing_windows(0, 5 * M15, M15, series.iter().map(open)).is_empty());
    assert_eq!(
        forming_candle(Some(bar(5)), Some(bar(6)), true, 5 * M15, open),
        Some(bar(5))
    );
    assert_eq!(
        forming_candle(Some(bar(5)), None, true, 6 * M15, open),
        None
    );
    assert_eq!(
        forming_candle(Some(bar(5)), Some(bar(6)), true, 6 * M15, open),
        Some(bar(6))
    );
}

#[test]
fn replay_freezes_input_pauses_at_a_gap_and_never_warms_from_the_future() {
    let mut series = vec![bar(0), bar(1), bar(2), bar(4), bar(5)];
    assert!(ReplayClock::new(&series, M15, 0, Some(3 * M15), open).is_none());
    let mut replay = ReplayClock::new(&series, M15, 0, Some(M15 + 1), open).unwrap();
    let settings = Indicators {
        ema: Some(2),
        atr: Some(2),
        vwap: Some(VwapAnchor::Day),
        volume: Some(2),
        average: Some(2),
        deviations: Some(2.),
        rsi: Some(2),
        macd: Some([1, 2, 2]),
    };
    let values = indicator_series(&series, M15, replay.cursor_ms, settings);
    assert_eq!(replay.visible_bars(), &series[..2]);
    assert_eq!(values[1].sma, Some(1.5));
    assert_eq!(values[1].atr, Some(2.));
    assert_eq!(values[1].vwap, Some(1.5));
    assert_eq!(values[1].bands, Some([0.5, 2.5]));
    assert_eq!(values[2..], [Readings::default(); 3]);
    assert!(replay.step());
    let before = indicator_series(&series, M15, 6 * M15, settings);
    assert_eq!(before[2].rsi, Some(100.));
    assert!(before[2].histogram.is_some());
    assert_eq!(before[3].ema, None);
    assert_eq!(before[3].vwap, Some(5.));
    merge_candle_slots(&mut series, vec![bar(3)], open);
    let repaired = indicator_series(&series, M15, 6 * M15, settings);
    assert_eq!(repaired[..3], before[..3]);
    assert!(repaired[4].ema.is_some());
    assert_eq!(repaired[4].vwap, Some(3.));
    assert!(replay.is_at_gap());
    assert!(!replay.step());
    assert_eq!(replay.cursor_ms, 3 * M15);
    assert_eq!(replay.visible_bars(), &series[..3]);
    let mut end = ReplayClock::new(&series, M15, 5 * M15, None, open).unwrap();
    assert!(!end.is_at_gap());
    assert!(!end.step());
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Key {
    #[default]
    Hour,
    Quarter,
}
impl MarketKey for Key {
    fn instrument(self) -> Instrument {
        Instrument::Btc
    }
    fn interval_label(self) -> &'static str {
        match self {
            Self::Quarter => "15m",
            Self::Hour => "1h",
        }
    }
    fn from_labels(instrument: Instrument, interval: &str) -> Option<Self> {
        [Self::Quarter, Self::Hour]
            .into_iter()
            .find(|key| key.instrument() == instrument && key.interval_label() == interval)
    }
}

#[test]
fn ten_quarter_hours_keep_absolute_endpoints_cutoff_and_exact_revision() {
    let start_ms = 36 * M15;
    let end_ms = start_ms + 10 * M15;
    let mark = Annotation::Rectangle {
        start_ms,
        end_ms,
        start_price: Price::from_dollars(100),
        end_price: Price::from_dollars(110),
    };
    let original = Annotation::Horizontal {
        start_ms,
        price: Price::from_dollars(100),
    };
    let source = AgentSource {
        drawing_ref: Uuid::new_v4(),
        revision: 7,
        original,
    };
    let mut drawings = Drawings::default();
    drawings.add(original);
    drawings.apply_agent_drawing(source, mark, Instrument::Btc);
    let mut frozen = Discussion::new(Key::Quarter, end_ms, drawings.snapshot());
    frozen.record_adjustments(&drawings);
    drawings.clear_attachments();
    frozen.remove_annotation(0);
    let wire = serde_json::to_value(&frozen).unwrap();
    assert_eq!(wire["annotations"][0]["start_price"], "100");
    assert_eq!(
        wire["adjustments"],
        serde_json::json!([{"annotation_index":0,"drawing_ref":source.drawing_ref,"revision":7}])
    );
    assert_eq!(wire.as_object().unwrap().len(), 8);
    let restored: Discussion<Key> = serde_json::from_value(wire).unwrap();
    assert_eq!(restored.supported_key(), Some(Key::Quarter));
    assert!(restored.matches_viewport("BTC", "15m", end_ms));
    assert!(!restored.matches_viewport("BTC", "1h", end_ms));
    assert!(!restored.matches_viewport("BTC", "15m", end_ms + 4 * M15));
    let range = AnchorRange::from_annotation(restored.annotations[0]);
    assert_eq!((range.start_ms, range.end_ms), (start_ms, end_ms));
    assert_eq!(range.midpoint(), start_ms + 5 * M15);
    assert!(!range.intersects((end_ms + 1, end_ms + 4 * M15)));
    assert!(AnchorRange::from_annotation(original).intersects((end_ms + 1, end_ms + 4 * M15)));
}

#[test]
fn equal_geometry_does_not_rebind_a_draft_to_a_different_revision() {
    let line = |price| Annotation::Horizontal {
        start_ms: M15,
        price: Price::from_dollars(price),
    };
    let original = line(100);
    let source = AgentSource {
        drawing_ref: Uuid::new_v4(),
        revision: 7,
        original,
    };
    let mut drawings = Drawings::default();
    drawings.apply_agent_drawing(source, line(110), Instrument::Btc);
    let mut draft = Discussion::new(Key::Hour, 4 * M15, drawings.snapshot());
    draft.record_adjustments(&drawings);
    drawings.apply_agent_drawing(
        AgentSource {
            revision: 8,
            ..source
        },
        line(110),
        Instrument::Btc,
    );
    drawings.add(line(110));
    let mut marks = drawings.marks.clone();
    assert_eq!(draft.restore_attachments(&mut marks, &[1], &drawings), [0]);
    let own = Discussion::new(Key::Hour, 4 * M15, vec![line(110)]);
    assert_eq!(own.restore_attachments(&mut marks, &[1], &drawings), [2]);
    assert_eq!(marks.len(), 3);
}

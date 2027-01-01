use hrafn_client::chart::series::Series;
use serde_json::json;

#[test]
fn forming_flag_matches_the_cutoff_without_moving_the_last_close() {
    for (interval, duration) in [
        ("15m", 900_000_i64),
        ("1h", 3_600_000),
        ("4h", 14_400_000),
        ("1d", 86_400_000),
    ] {
        let end = 1_798_794_000_000_i64 / duration * duration;
        let mut series = Series::default();
        for (delta, excluded) in [(0, false), (0, true), (1, true), (1, false)] {
            let cutoff = end + delta;
            let page = serde_json::from_value(json!({
                "kind":"candles", "instrument":"ETH", "venue":"hyperliquid", "network":"MAINNET",
                "basis":"perpetual_trade_ohlcv", "instrument_type":"perpetual", "interval":interval,
                "as_of_ms":cutoff, "observed_at_ms":cutoff, "source_time_ms":end, "status":"current",
                "forming_excluded":excluded, "requested_count":1, "missing_count":0,
                "candles":[{"open_time_ms":end-duration, "close_time_ms":end,
                "open":"3468", "high":"3495", "low":"3455", "close":"3475", "volume":"2.3"}]
            })).unwrap();
            let result = series.load(page, 360., 400., 3., 1);
            if excluded == (delta != 0) {
                series.project(result.unwrap());
                assert!(!series.layer.is_empty());
            } else {
                assert_eq!(result.unwrap_err(), "invalid_market");
            }
            assert_eq!(series.cutoff_ms, cutoff);
            assert_eq!(series.bars.len(), 1);
            assert_eq!(series.bars[0].time_ms + duration, end);
        }
    }
}

use super::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write;

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Target {
    pub session: Uuid,
    pub task: Uuid,
    pub revision: u64,
    pub run: Option<Uuid>,
    pub personal: Option<(Uuid, Option<Uuid>)>,
    #[serde(skip)]
    pub generation: u64,
}

impl Target {
    fn path(self) -> String {
        let mut path = format!(
            "/v1/sessions/{}/studies/{}/export?revision={}",
            self.session, self.task, self.revision
        );
        if let Some(run) = self.run {
            path.push_str(&format!("&run_ref={run}"));
        }
        if let Some((personal, event)) = self.personal {
            let source = event.map_or_else(|| "today".to_owned(), |id| id.to_string());
            path.push_str(&format!("&personal_ref={personal}&source_ref={source}"));
        }
        path
    }
}

pub(crate) type Files = Vec<(&'static str, Vec<u8>)>;

impl Client {
    pub(crate) fn get_study_files(&self, target: Target, study: &Study) -> Result<Files, Failure> {
        let response = self.get(&target.path()).map_err(|_| Failure::Unavailable)?;
        let body: Value = read(response)?;
        build_files(body, target, study).ok_or(Failure::Conflict)
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn pretty(value: &Value) -> Option<Vec<u8>> {
    let mut bytes = serde_json::to_vec_pretty(value).ok()?;
    bytes.push(b'\n');
    Some(bytes)
}

// Match study_files.py byte for byte. Only the evidence digest uses sorted keys.
// The analysis input must preserve the original decimal strings and candle key order.
fn build_files(mut body: Value, target: Target, visible: &Study) -> Option<Files> {
    let Target {
        session,
        task,
        revision,
        run,
        ..
    } = target;
    let evidence = body.get_mut("evidence")?.take();
    let analysis = body.get_mut("analysis")?.take();
    if body != json!({"schema_version":1,"session_ref":session,"evidence":null,"analysis":null}) {
        return None;
    }
    let study: Study = serde_json::from_value(evidence["study"].clone()).ok()?;
    let selection = &evidence["selection"];
    let artifact = &evidence["artifact"];
    let step = Interval::from_label(&study.interval)?.ms();
    let count = study
        .lookback_days
        .checked_mul((86_400_000 / step) as u64)?;
    let pages_per_instrument = count.div_ceil(100);
    let as_of = selection["as_of_ms"].as_i64()?;
    if !study.valid()
        || count > 5000
        || study.total_pages != (1 + pages_per_instrument) * study.instruments.len() as u64
        || study.end_ms.checked_add(step)? > as_of
        || selection.as_object()?.len() != 9
        || selection["annotation_index"].as_u64().is_none()
        || !matches!(selection["instrument"].as_str()?, "BTC" | "ETH" | "SOL")
        || parse_chart_decimal(selection["start_price"].as_str()?).ok()? <= 0.
        || parse_chart_decimal(selection["end_price"].as_str()?).ok()? <= 0.
        || selection["start_price"] == selection["end_price"]
        || study.status != Status::Completed
        || study.task_ref != task
        || study.revision != revision
        || study.completed_pages != study.total_pages
        || study.total_pages == 0
        || study.summary.is_empty()
        || !(7..=365).contains(&study.lookback_days)
        || selection["kind"] != "rectangle"
        || selection["interval"] != study.interval
        || selection["start_ms"] != study.start_ms
        || selection["end_ms"] != study.end_ms
        || artifact.as_object()?.len() != 5
        || selection != &artifact["selection"]
        || evidence.as_object()?.len() != 4
    {
        return None;
    }
    // Personal analysis responses may omit the compact highlights.
    let mut expected = visible.clone();
    if expected.highlights.is_empty() {
        expected.highlights = study.highlights.clone();
    }
    if study != expected {
        return None;
    }
    samples::validate_evidence(&evidence, &study).ok()?;
    let mut bundle = json!({"session_ref":session});
    bundle
        .as_object_mut()?
        .extend(evidence.as_object()?.clone());
    let mut canonical = bundle.clone();
    canonical.sort_all_objects();
    let checksum = digest(&serde_json::to_vec(&canonical).ok()?);
    bundle["sha256"] = json!(checksum);
    let mut csv =
        String::from("instrument,interval,open_time_ms,close_time_ms,open,high,low,close,volume\n");
    let mut coverage = Vec::new();
    let mut series = Vec::new();
    let interval = &study.interval;
    for (result, name) in artifact["results"]
        .as_array()?
        .iter()
        .zip(&study.instruments)
    {
        let data = &result["data"];
        if data["spec"]
            != json!({"instrument":name,"interval":interval,"start_ms":study.start_ms,"end_ms":study.end_ms,
            "as_of_ms":selection["as_of_ms"],"lookback_days":study.lookback_days,"include_volume":study.include_volume})
            || result["summary"].as_str()?.is_empty()
        {
            return None;
        }
        let pages = data["pages"].as_array()?;
        if pages.len() as u64 != pages_per_instrument {
            return None;
        }
        let mut bars = Vec::new();
        for (i, page) in pages.iter().enumerate().rev() {
            if page["status"] != "current"
                || page["observed_at_ms"].as_i64()? < as_of
                || page["requested_count"] != (count - i as u64 * 100).min(100)
                || page["missing_count"] != 0
                || page["forming_excluded"] != false
            {
                return None;
            }
            for bar in page["candles"].as_array()? {
                writeln!(
                    csv,
                    "{name},{interval},{},{},{},{},{},{},{}",
                    bar["open_time_ms"],
                    bar["close_time_ms"],
                    bar["open"].as_str()?,
                    bar["high"].as_str()?,
                    bar["low"].as_str()?,
                    bar["close"].as_str()?,
                    bar["volume"].as_str()?
                )
                .ok()?;
                bars.push(bar);
            }
        }
        coverage.push(
            json!({"instrument":name,"rows":bars.len(),"open_time_ms":bars.first()?["open_time_ms"],
            "close_time_ms":bars.last()?["close_time_ms"],"pages":pages.len()}),
        );
        series.push(json!({"instrument":name,"interval":interval,"bars":bars}));
    }
    let mut files = vec![
        ("evidence.json", pretty(&bundle)?),
        ("candles.csv", csv.into_bytes()),
    ];
    let market = json!({"venue":"hyperliquid","network":"MAINNET","basis":"perpetual_trade_ohlcv"});
    let metadata = if let Some(run) = run {
        let question = analysis["question"].as_str()?;
        let script = analysis["code"].as_str()?;
        let raw = analysis["result_json"].as_str()?;
        let report: Value = serde_json::from_str(raw).ok()?;
        let input = serde_json::to_vec(&json!({"series":series})).ok()?;
        let mut source = market.clone();
        source.as_object_mut()?.extend(
            json!({"evidence_sha256":checksum,"task_ref":task,"revision":revision,
            "interval":interval,"instruments":study.instruments})
            .as_object()?
            .clone(),
        );
        if analysis["run_ref"] != json!(run)
            || analysis["revision"] != revision
            || question.trim().is_empty()
            || script.trim().is_empty()
            || report["source"] != source
            || report["script_sha256"] != digest(script.as_bytes())
            || report["input_sha256"] != digest(&input)
            || !report["result"].is_object()
            || report["timeout_seconds"] != 10
            || !matches!(
                report["backend"].as_str()?,
                "local/bwrap+seccomp" | "omarchy/bwrap+seccomp"
            )
            || report["python"].as_str()?.is_empty()
        {
            return None;
        }
        for key in ["worker_sha256", "sha256"] {
            let hash = report[key].as_str()?;
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return None;
            }
        }
        files.extend([
            ("analysis.py", script.as_bytes().to_vec()),
            ("analysis-input.json", input),
            ("analysis-result.json", raw.as_bytes().to_vec()),
        ]);
        json!({"run_ref":run,"question":question,"python":report["python"],"backend":report["backend"],
            "timeout_seconds":10,"worker_sha256":report["worker_sha256"],"execution_report_sha256":report["sha256"]})
    } else if analysis.is_null() {
        Value::Null
    } else {
        return None;
    };
    let hashes: serde_json::Map<_, _> = files
        .iter()
        .map(|(name, data)| (name.to_string(), json!(digest(data))))
        .collect();
    let manifest = json!({"schema_version":1,"session_ref":session,"task_ref":task,"revision":revision,"market":market,
        "interval":interval,"selection":selection,"lookback_days":study.lookback_days,"include_volume":study.include_volume,
        "coverage":coverage,"evidence_sha256":checksum,
        "candles":"Saved closed candles in instrument order and ascending UTC time. Prices and volumes are source decimals.",
        "analysis":metadata,"files":hashes});
    files.push(("source.json", pretty(&manifest)?));
    Some(files)
}

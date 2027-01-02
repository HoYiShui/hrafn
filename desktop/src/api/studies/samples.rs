use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Direction {
    Up,
    Flat,
    Down,
}

impl Direction {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Up => "涨",
            Self::Flat => "平",
            Self::Down => "跌",
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Forecast {
    pub request_id: Uuid,
    pub model: String,
    pub predicted_at_ms: i64,
    pub directions: [Direction; 2],
}

impl Client {
    pub(crate) fn request_forecast(
        &self,
        session: Uuid,
        task: Uuid,
        input: serde_json::Value,
    ) -> Result<Forecast, Failure> {
        let response = self
            .agent
            .post(format!(
                "{}/v1/sessions/{session}/studies/{task}/forecast",
                self.base
            ))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .config()
            .timeout_global(Some(Duration::from_secs(305)))
            .build()
            .send(serde_json::to_vec(&input).map_err(|_| Failure::Unavailable)?)
            .map_err(|_| Failure::Unavailable)?;
        let forecast: Forecast = read(response)?;
        if input["request_id"] != forecast.request_id.to_string()
            || forecast.model.is_empty()
            || forecast.predicted_at_ms <= 0
        {
            return Err(Failure::Conflict);
        }
        Ok(forecast)
    }
}

#[derive(Deserialize)]
struct Detail {
    schema_version: u64,
    study: Study,
    artifact: Artifact,
}

#[derive(Deserialize)]
struct Artifact {
    schema_version: u64,
    task_ref: Uuid,
    revision: u64,
    results: Vec<StudyResult>,
}

#[derive(Deserialize)]
struct StudyResult {
    report: Report,
    data: Dataset,
}

#[derive(Deserialize)]
struct Dataset {
    pages: Vec<CandlesResult>,
}

#[derive(Deserialize)]
struct Report {
    instrument: String,
    interval: String,
    matches: Vec<Sample>,
}

#[derive(Deserialize)]
pub(crate) struct Sample {
    pub start_ms: i64,
    pub end_ms: i64,
    pub close: String,
    pub close_24h: String,
    pub close_7d: String,
    pub return_24h_pct: String,
    pub return_7d_pct: String,
}

pub(crate) struct Series {
    pub key: ChartKey,
    pub bars: Vec<Candle>,
    pub samples: Vec<Sample>,
}

impl Client {
    pub(crate) fn get_study_samples(
        &self,
        session: Uuid,
        study: &Study,
    ) -> Result<Vec<Series>, Failure> {
        let path = format!(
            "/v1/sessions/{session}/studies/{}?revision={}",
            study.task_ref, study.revision
        );
        let detail: Detail = read(self.get(&path).map_err(|_| Failure::Unavailable)?)?;
        detail.into_series(study)
    }
}

pub(super) fn validate_evidence(value: &serde_json::Value, study: &Study) -> Result<(), Failure> {
    let detail: Detail = serde_json::from_value(value.clone()).map_err(|_| Failure::Conflict)?;
    detail.into_series(study).map(|_| ())
}

impl Detail {
    fn into_series(self, study: &Study) -> Result<Vec<Series>, Failure> {
        let detail = self;
        let artifact = detail.artifact;
        if detail.schema_version != 1
            || artifact.schema_version != 1
            || detail.study.task_ref != study.task_ref
            || detail.study.revision != study.revision
            || detail.study.status != Status::Completed
            || artifact.task_ref != study.task_ref
            || artifact.revision != study.revision
            || artifact.results.len() != study.instruments.len()
        {
            return Err(Failure::Conflict);
        }
        artifact
            .results
            .into_iter()
            .zip(&study.instruments)
            .map(|(result, name)| result.into_series(study, name).ok_or(Failure::Unavailable))
            .collect()
    }
}

impl StudyResult {
    fn into_series(self, study: &Study, name: &str) -> Option<Series> {
        let interval = Interval::from_label(&study.interval)?;
        let instrument = Instrument::ALL.into_iter().find(|i| i.label() == name)?;
        let key = ChartKey::new(instrument, interval);
        let samples = self.report.matches;
        if self.report.instrument != name
            || self.report.interval != study.interval
            || !(1..=20).contains(&samples.len())
        {
            return None;
        }
        let step = interval.ms();
        let mut cursor = study.end_ms.checked_add(step)?;
        let mut bars = Vec::new();
        // Artifact pages run newest first, candles within a page oldest first.
        for page in self.data.pages {
            let count = page.requested_count;
            if !(1..=CANDLE_COUNT).contains(&count) {
                return None;
            }
            let (page, _) = page.into_closed_candles(key, Some(cursor), count).ok()?;
            if page.len() != count {
                return None;
            }
            cursor -= count as i64 * step;
            bars.extend(page.into_iter().rev());
        }
        bars.reverse();
        let day = (86_400_000 / step) as usize;
        if bars.len() as u64 != study.lookback_days.checked_mul(day as u64)? {
            return None;
        }
        let duration = study
            .end_ms
            .checked_sub(study.start_ms)?
            .checked_add(step)?;
        for sample in &samples {
            // Match end_ms is a close time, unlike the original selection's last open.
            let end = bars
                .binary_search_by_key(&sample.end_ms, |b| b.time.as_millisecond() + step)
                .ok()?;
            if sample.start_ms < cursor
                || sample.start_ms >= sample.end_ms
                || sample.end_ms.checked_sub(sample.start_ms)? != duration
                || sample.start_ms % step != 0
                || bars.get(end + 7 * day)?.time.as_millisecond() + step > study.start_ms
                || !valid_median(&sample.return_24h_pct)
                || !valid_median(&sample.return_7d_pct)
            {
                return None;
            }
            for (offset, close) in [
                (0, &sample.close),
                (day, &sample.close_24h),
                (7 * day, &sample.close_7d),
            ] {
                if bars[end + offset].close != parse_chart_decimal(close).ok()? {
                    return None;
                }
            }
        }
        Some(Series { key, bars, samples })
    }
}

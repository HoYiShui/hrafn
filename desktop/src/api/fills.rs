use super::{Client, StatusCode, read_json};
use crate::annotation::Instrument;
use serde::Deserialize;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct ChartFill {
    pub fill_ref: Uuid,
    pub executed_at_ms: i64,
    pub price: String,
    pub quantity: String,
    pub side: FillSide,
    pub fee: String,
    pub fee_asset: String,
    pub source: FillSource,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FillSide {
    Buy,
    Sell,
}

impl FillSide {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Buy => "买入",
            Self::Sell => "卖出",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct FillSource {
    pub record_ref: Uuid,
    pub revision: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub(crate) struct ChartFills {
    pub fills: Vec<ChartFill>,
    pub truncated: bool,
}

impl Client {
    pub(crate) fn list_chart_fills(
        &self,
        session: Uuid,
        instrument: Instrument,
        from_ms: i64,
        through_ms: i64,
    ) -> Result<ChartFills, String> {
        let path = format!(
            "/v1/sessions/{session}/chart-fills?instrument={}&from_ms={from_ms}&through_ms={through_ms}",
            instrument.label(),
        );
        let mut page: ChartFills = read_json(self.get(&path)?, StatusCode::OK)?;
        page.fills
            .retain(|fill| (from_ms..=through_ms).contains(&fill.executed_at_ms));
        Ok(page)
    }
}

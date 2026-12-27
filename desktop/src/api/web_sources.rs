use super::ToolProgress;
use serde::{Deserialize, Deserializer};

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct WebSourceCall {
    #[serde(flatten)]
    pub tool: ToolProgress,
    pub receipt: WebSourceReceipt,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub(crate) enum WebSourceReceipt {
    Failed {
        error: String,
        attempted_at_ms: i64,
    },
    Search {
        #[serde(flatten)]
        observation: WebObservation,
        items: Vec<WebItem>,
        truncated: bool,
    },
    Fetch {
        #[serde(flatten)]
        observation: WebObservation,
        item: Box<WebItem>,
        characters_read: usize,
        coverage: Option<BodyCoverage>,
    },
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct WebObservation {
    pub source: String,
    pub feed_url: String,
    pub retrieved_at_ms: i64,
    pub known_at_ms: Option<i64>,
    pub observed_after_cutoff: bool,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct WebItem {
    pub title: String,
    pub url: String,
    pub published_at_ms: Option<i64>,
    pub updated_at_ms: Option<i64>,
    pub publication: String,
    pub latest_update: String,
    pub freshness: Option<WebFreshness>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct WebFreshness {
    pub event_at_ms: Option<i64>,
    pub publication_claims: Vec<PublicationClaim>,
    pub publication_conflict: bool,
    pub update_conflict: bool,
    pub updated_on: Option<String>,
    pub availability: String,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct PublicationClaim {
    pub field: String,
    pub at_ms: Option<i64>,
    pub on: Option<String>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct BodyCoverage {
    pub start: usize,
    pub end: usize,
    pub total: usize,
    pub unit: String,
    pub ranges: Vec<(usize, usize)>,
    pub complete: bool,
}

pub(super) fn read_web_sources<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Vec<WebSourceCall>, D::Error> {
    let value = serde_json::Value::deserialize(input)?;
    Ok(value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|call| serde_json::from_value::<WebSourceCall>(call.clone()).ok())
        .filter(|call| call.tool.is_web_source() && call.tool.label().is_some())
        .collect())
}

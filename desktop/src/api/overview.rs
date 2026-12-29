use super::*;

#[derive(Deserialize)]
pub(crate) struct PersonalOverview {
    schema_version: u64,
    pub account_risk: Vec<AccountRisk>,
    pub portfolio: Option<Portfolio>,
    #[serde(default)]
    pub account_details: Vec<AccountDetail>,
}

#[derive(Deserialize)]
pub(crate) struct AccountDetail {
    pub session_ref: Uuid,
    #[serde(flatten)]
    pub observation: Observation,
    pub balances: AccountField<Vec<Balance>>,
    pub positions: AccountField<Vec<Position>>,
    pub margin: AccountField<Margin>,
    pub withdrawable: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub(crate) enum AccountField<T> {
    Known(T),
    Partial(T),
    Unknown,
}

#[derive(Deserialize)]
pub(crate) struct Balance {
    pub asset: String,
    pub total: String,
    pub available: String,
}

#[derive(Deserialize)]
pub(crate) struct Position {
    pub market: String,
    pub side: Side,
    pub quantity: String,
}

#[derive(Deserialize)]
pub(crate) struct Margin {
    pub asset: String,
    pub available: String,
    pub used: String,
}

#[derive(Deserialize)]
pub(crate) struct Portfolio {
    pub accounts: usize,
    pub current: usize,
    pub stale: usize,
    pub unknown: usize,
    pub duplicates: usize,
    pub gaps: Gaps,
    pub groups: Vec<Group>,
    oldest_source_us: Option<String>,
    latest_observed_ms: Option<i64>,
}

impl Portfolio {
    pub fn is_current(&self, now: i64) -> bool {
        if self.current == 0 {
            return self.groups.is_empty();
        }
        let (Some(source), Some(observed)) = (&self.oldest_source_us, self.latest_observed_ms)
        else {
            return false;
        };
        is_current(source, observed, now) == Some(true)
    }
}

#[derive(Deserialize)]
pub(crate) struct Gaps {
    pub positions: usize,
    pub margin: usize,
    pub pnl: usize,
    pub liquidation: usize,
}

#[derive(Deserialize)]
pub(crate) struct Group {
    pub exchange: String,
    pub network: String,
    pub asset: Option<String>,
    pub net: Vec<Net>,
    pub margin_used: Option<String>,
    pub unrealized_pnl: Option<String>,
    pub distances: Vec<Distance>,
}

#[derive(Deserialize)]
pub(crate) struct Net {
    pub market: String,
    pub quantity: String,
}

#[derive(Deserialize)]
pub(crate) struct Distance {
    pub session_ref: Uuid,
    pub market: String,
    pub percent: String,
}

#[derive(Deserialize)]
pub(crate) struct AccountRisk {
    pub session_ref: Uuid,
    #[serde(flatten)]
    pub risk: Risk,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(crate) enum Risk {
    Unknown,
    Stale(Observation),
    Current {
        #[serde(flatten)]
        observation: Observation,
        positions: Positions,
    },
}

#[derive(Deserialize)]
pub(crate) struct Observation {
    pub exchange: String,
    pub network: String,
    pub observed_at_ms: i64,
    source_time_us: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub(crate) enum Positions {
    Known(Vec<Exposure>),
    Partial(Vec<Exposure>),
}

#[derive(Deserialize)]
pub(crate) struct Exposure {
    pub market: String,
    pub side: Side,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Side {
    Long,
    Short,
}

impl Observation {
    // Mirror get_freshness in contracts/facts.ts, including the exact microsecond boundary.
    pub fn is_current(&self, now_ms: i64) -> Option<bool> {
        is_current(&self.source_time_us, self.observed_at_ms, now_ms)
    }
}

fn is_current(time: &str, observed: i64, now_ms: i64) -> Option<bool> {
    let source = time.parse::<i64>().ok()?;
    if time.len() != 16
        || source < 1_000_000_000_000_000
        || now_ms < observed
        || source > observed.checked_mul(1000)?
    {
        return None;
    }
    Some(now_ms.checked_mul(1000)? - source <= 30_000_000)
}

impl Risk {
    // Drop expired exposures permanently, even if the wall clock later moves backwards.
    pub fn expire(&mut self, now_ms: i64) -> bool {
        let Self::Current { observation, .. } = self else {
            return false;
        };
        match observation.is_current(now_ms) {
            Some(true) => return false,
            None => *self = Self::Unknown,
            Some(false) => {
                if let Self::Current { observation, .. } = std::mem::replace(self, Self::Unknown) {
                    *self = Self::Stale(observation);
                }
            }
        }
        true
    }

    pub fn visible(&self, now_ms: i64) -> (Option<&Observation>, Option<&Positions>) {
        match self {
            Self::Current {
                observation,
                positions,
            } => match observation.is_current(now_ms) {
                Some(true) => (Some(observation), Some(positions)),
                Some(false) => (Some(observation), None),
                None => (None, None),
            },
            Self::Stale(observation) => (Some(observation), None),
            Self::Unknown => (None, None),
        }
    }
}

pub(crate) enum OverviewError {
    Unavailable,
    Unsupported,
    Denied,
    Invalid,
}

impl Client {
    pub(crate) fn get_personal_overview(&self) -> Result<PersonalOverview, OverviewError> {
        read_overview(
            self.get("/v1/personal/overview")
                .map_err(|_| OverviewError::Unavailable)?,
        )
    }

    pub(crate) fn get_personal_accounts(&self) -> Result<PersonalOverview, OverviewError> {
        let response = self
            .get("/v1/personal/overview?account_details=1")
            .map_err(|_| OverviewError::Unavailable)?;
        if response.status() == StatusCode::BAD_REQUEST {
            return self.get_personal_overview();
        }
        read_overview(response)
    }
}

fn read_overview(response: Response<ureq::Body>) -> Result<PersonalOverview, OverviewError> {
    use OverviewError::*;
    match response.status() {
        StatusCode::NOT_FOUND => return Err(Unsupported),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(Denied),
        status if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => {
            return Err(Unavailable);
        }
        _ => {}
    }
    let body: PersonalOverview = read_json(response, StatusCode::OK).map_err(|_| Invalid)?;
    let mut ids = std::collections::HashSet::new();
    let mut details = std::collections::HashSet::new();
    if body.schema_version != 1
        || body
            .account_risk
            .iter()
            .any(|r| r.session_ref.is_nil() || !ids.insert(r.session_ref))
        || body
            .account_details
            .iter()
            .any(|row| !ids.contains(&row.session_ref) || !details.insert(row.session_ref))
    {
        return Err(Invalid);
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn freshness_uses_source_microseconds_and_rejects_impossible_clocks() {
        let mut observation = Observation {
            exchange: "hyperliquid".into(),
            network: "replay".into(),
            observed_at_ms: 1800000000100,
            source_time_us: "1800000000000000".into(),
        };
        assert_eq!(observation.is_current(1800000030000), Some(true));
        observation.source_time_us = "1799999999999999".into();
        assert_eq!(observation.is_current(1800000030000), Some(false));
        assert_eq!(observation.is_current(1800000000099), None);
        observation.source_time_us = "1800000000100001".into();
        assert_eq!(observation.is_current(1800000000200), None);
    }
}

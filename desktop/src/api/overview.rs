use super::*;

#[derive(Deserialize)]
struct ResponseBody {
    schema_version: u64,
    account_risk: Vec<AccountRisk>,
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
    fn is_current(&self, now_ms: i64) -> Option<bool> {
        let source = self.source_time_us.parse::<i64>().ok()?;
        if self.source_time_us.len() != 16
            || source < 1_000_000_000_000_000
            || now_ms < self.observed_at_ms
            || source > self.observed_at_ms.checked_mul(1000)?
        {
            return None;
        }
        Some(now_ms.checked_mul(1000)? - source <= 30_000_000)
    }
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
    pub(crate) fn get_personal_overview(&self) -> Result<Vec<AccountRisk>, OverviewError> {
        use OverviewError::*;
        let response = self.get("/v1/personal/overview").map_err(|_| Unavailable)?;
        match response.status() {
            StatusCode::NOT_FOUND => return Err(Unsupported),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(Denied),
            status if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => {
                return Err(Unavailable);
            }
            _ => {}
        }
        let body: ResponseBody = read_json(response, StatusCode::OK).map_err(|_| Invalid)?;
        let mut ids = std::collections::HashSet::new();
        if body.schema_version != 1
            || body
                .account_risk
                .iter()
                .any(|r| r.session_ref.is_nil() || !ids.insert(r.session_ref))
        {
            return Err(Invalid);
        }
        Ok(body.account_risk)
    }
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

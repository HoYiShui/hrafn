//! One runtime per device, subject and session. Feed completed edits only.
//! Dispatch `Authorized` after verification, then `Connect`. Execute each returned
//! request once and dispatch `effect.response(status, bytes)` or `effect.failed()`.
//! The platform owns the destination, credentials and scheduling.
use crate::annotation::{Annotation, Instrument, Price};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

mod core;
mod http;
mod store;
pub use core::{Core, Intent};
pub use http::{Effect, Response};
pub use store::{Control, Runtime, Sqlite, Store, Stored};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scope {
    pub device: String,
    pub subject: String,
    pub session_ref: Uuid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Source {
    pub drawing_ref: Uuid,
    pub revision: u64,
}

/// Supply the authorized drawing from the current session read. A historical
/// read may establish the old version even when a new discussion cannot use it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceRead {
    Unverified,
    Unavailable,
    Current(Source),
    Historical(Source),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceStatus {
    Unbound,
    Unverified,
    Inaccessible,
    Changed,
    Exact,
}

impl Value {
    pub fn source_for_discussion(&self, read: SourceRead) -> SourceStatus {
        match read {
            SourceRead::Historical(_) => self.source_for_history(SourceRead::Unverified),
            other => self.source_for_history(other),
        }
    }
    pub fn source_for_history(&self, read: SourceRead) -> SourceStatus {
        let Some(target) = self.source else {
            return SourceStatus::Unbound;
        };
        match read {
            SourceRead::Unverified => SourceStatus::Unverified,
            SourceRead::Unavailable => SourceStatus::Inaccessible,
            SourceRead::Current(s) | SourceRead::Historical(s) => {
                if s.drawing_ref != target.drawing_ref {
                    SourceStatus::Unverified
                } else if s.revision != target.revision {
                    SourceStatus::Changed
                } else {
                    SourceStatus::Exact
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Submitted {
    pub event_ref: Uuid,
    pub annotation_index: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Value {
    pub instrument: Instrument,
    pub interval: String,
    pub as_of_ms: i64,
    pub annotation: Annotation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submitted: Option<Submitted>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Item {
    pub op_id: Uuid,
    pub annotation_ref: Uuid,
    pub revision: u64,
    pub cursor: u64,
    pub deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Watch {
    pub watch_ref: Uuid,
    pub revision: u64,
    pub status: String,
    pub name: String,
    pub price: Price,
    pub direction: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Pause,
    Resume,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    Authorized,
    Revoked,
    Connect,
    Disconnect,
    Suspend,
    Resume,
    Refresh,
    Put {
        op_id: Uuid,
        annotation_ref: Uuid,
        value: Value,
    },
    /// Loaded by the executor from the same device and subject, never a wire command.
    #[serde(skip)]
    ImportLocal(Vec<(Uuid, Uuid, Value)>),
    Link {
        op_id: Uuid,
        annotation_ref: Uuid,
        submitted: Submitted,
    },
    Delete {
        op_id: Uuid,
        annotation_ref: Uuid,
    },
    Undo {
        op_id: Uuid,
    },
    AcceptRemote {
        annotation_ref: Uuid,
    },
    KeepLocal {
        annotation_ref: Uuid,
        op_id: Uuid,
    },
    RetrySave,
    ReadWatches(Submitted),
    Control {
        request_id: Uuid,
        watch_ref: Uuid,
        expected_revision: u64,
        action: Action,
    },
    Response(Response),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    Unverified,
    Authorized,
    Denied,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Connection {
    Offline,
    Connecting,
    Reconciling,
    Online,
    Retry,
    AwaitingAuthorization,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Unsaved,
    Pending,
    Checking,
    Conflict,
    Rejected,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Edit {
    pub op_id: Uuid,
    pub annotation_ref: Uuid,
    pub expected_revision: u64,
    pub value: Option<Value>,
    pub status: Status,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct View {
    pub access: Access,
    pub connection: Connection,
    pub suspended: bool,
    pub cursor: Option<u64>,
    pub caught_up: bool,
    pub remote: BTreeMap<Uuid, Item>,
    pub visible: BTreeMap<Uuid, Value>,
    pub pending: Vec<Edit>,
    pub watches: BTreeMap<Uuid, Vec<Watch>>,
    pub can_undo: bool,
    pub undo_count: usize,
    pub control: Option<Control>,
    pub can_retry_control: bool,
}

#[derive(Debug)]
pub enum Error {
    Database(rusqlite::Error),
    Json(serde_json::Error),
    ConcurrentWrite,
    InvalidEdit,
    Unavailable,
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Database(e)
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::Json(e)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for Error {}

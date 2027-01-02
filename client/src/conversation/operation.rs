use uuid::Uuid;

pub enum SaveError {
    VersionConflict,
    Rejected(String),
    Unconfirmed(String),
}

/// The editor retains its draft and base version while this state tracks the remote operation.
#[derive(Debug, PartialEq, Eq)]
pub enum SaveState<Saved, Current> {
    Preview,
    Saving,
    Unconfirmed(String),
    Rejected(String),
    ReadingCurrent,
    Conflict(Result<Option<Current>, String>),
    Saved(Saved),
}

impl<S, C> SaveState<S, C> {
    /// Returns whether this is an explicit retry of the original request.
    pub fn start_save_if_allowed(&mut self) -> Option<bool> {
        let retry = match self {
            Self::Preview => false,
            Self::Unconfirmed(_) => true,
            _ => return None,
        };
        *self = Self::Saving;
        Some(retry)
    }

    pub fn from_receipt(result: Result<S, SaveError>) -> Self {
        match result {
            Ok(saved) => Self::Saved(saved),
            Err(SaveError::Unconfirmed(error)) => Self::Unconfirmed(error),
            Err(SaveError::Rejected(error)) => Self::Rejected(error),
            Err(SaveError::VersionConflict) => Self::ReadingCurrent,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PersonalMainChange {
    pub archive: Uuid,
    pub restore: Option<Uuid>,
}

impl PersonalMainChange {
    pub fn can_select(
        self,
        current: Option<Self>,
        origin: usize,
        selected: usize,
        saved: bool,
    ) -> bool {
        saved && selected == origin && current == Some(self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    Create(Uuid),
    Discover(Uuid),
}

pub enum SessionCreationError {
    Retry(&'static str),
    Rejected(&'static str),
}

#[derive(Debug, Default)]
pub enum Creation {
    #[default]
    Idle,
    Pending {
        request: Request,
        open_from: Option<usize>,
    },
    Failed {
        retry: Option<Request>,
        status: &'static str,
    },
}

impl Creation {
    pub fn retry_request(&self) -> Option<Request> {
        match self {
            Self::Failed { retry, .. } => *retry,
            _ => None,
        }
    }

    /// A successful POST changes future retries to directory reads, even if selection was cancelled.
    pub fn apply_receipt(
        &mut self,
        key: Uuid,
        result: Result<Uuid, SessionCreationError>,
    ) -> Option<Uuid> {
        let Self::Pending {
            request: Request::Create(expected),
            open_from,
        } = *self
        else {
            return None;
        };
        if expected != key {
            return None;
        }
        match result {
            Ok(session) => {
                *self = Self::Pending {
                    request: Request::Discover(session),
                    open_from,
                };
                Some(session)
            }
            Err(error) => {
                let (retry, status) = match error {
                    SessionCreationError::Retry(status) => (Some(Request::Create(key)), status),
                    SessionCreationError::Rejected(status) => (None, status),
                };
                *self = Self::Failed { retry, status };
                None
            }
        }
    }
}

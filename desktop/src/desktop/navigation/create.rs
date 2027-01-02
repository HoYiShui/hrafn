use super::*;
use crate::api::SessionCreationError;

#[derive(Clone, Copy)]
pub(super) enum Request {
    Create(Uuid),
    Discover(Uuid),
}

#[derive(Default)]
pub(super) enum Creation {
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

impl Desktop {
    pub(in crate::desktop) fn cancel_session_creation_selection(&mut self) {
        if let Creation::Pending { open_from, .. } = &mut self.navigation.creation {
            *open_from = None;
        }
    }

    pub(in crate::desktop) fn can_create_session(&self) -> bool {
        self.session_directory_client().is_some() && !self.is_session_creation_pending()
    }

    pub(in crate::desktop) fn session_creation_status(&self) -> Option<&'static str> {
        match self.navigation.creation {
            Creation::Idle if self.session_directory_client().is_none() => {
                Some("连接 Hrafn 后可新建会话")
            }
            Creation::Idle => None,
            Creation::Pending { request, .. } => Some(match request {
                Request::Create(_) => "正在新建会话…",
                Request::Discover(_) => "会话已创建，正在加载…",
            }),
            Creation::Failed { status, .. } => Some(status),
        }
    }

    pub(in crate::desktop) fn create_session(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.create_session_in_group(None, window, cx);
    }

    pub(super) fn create_session_in_group(
        &mut self,
        target: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_create_session() {
            return;
        }
        let client = self.session_directory_client().unwrap().clone();
        let request = match self.navigation.creation {
            Creation::Failed {
                retry: Some(request),
                ..
            } => request,
            _ => {
                self.navigation.creation_group = target;
                Request::Create(Uuid::new_v4())
            }
        };
        self.navigation.creation = Creation::Pending {
            request,
            open_from: Some(self.current),
        };
        cx.notify();

        let Request::Create(key) = request else {
            self.refresh_navigation_sessions(window, cx);
            return;
        };
        let task = cx.background_spawn(async move { client.create_session(key) });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                let Creation::Pending { open_from, .. } = app.navigation.creation else {
                    return;
                };
                app.navigation.creation = match result {
                    Ok(session) => Creation::Pending {
                        request: Request::Discover(session),
                        open_from,
                    },
                    Err(SessionCreationError::Retry(status)) => Creation::Failed {
                        retry: Some(request),
                        status,
                    },
                    Err(SessionCreationError::Rejected(status)) => Creation::Failed {
                        retry: None,
                        status,
                    },
                };
                if result.is_ok() {
                    app.refresh_navigation_sessions(window, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(in crate::desktop) fn is_session_creation_pending(&self) -> bool {
        matches!(self.navigation.creation, Creation::Pending { .. })
    }

    pub(in crate::desktop) fn get_pending_created_session(&self) -> Option<Uuid> {
        match self.navigation.creation {
            Creation::Pending {
                request: Request::Discover(session),
                ..
            } => Some(session),
            _ => None,
        }
    }

    pub(in crate::desktop) fn finish_session_creation(
        &mut self,
        requested: Option<Uuid>,
        visible: Option<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Creation::Pending {
            request: Request::Discover(session),
            open_from,
        } = self.navigation.creation
        else {
            return;
        };
        // A directory read that started before the POST receipt can miss the new Session.
        if requested != Some(session) {
            self.refresh_navigation_sessions(window, cx);
            return;
        }
        let Some(index) = visible.filter(|&index| !self.is_navigation_revoked(index)) else {
            self.navigation.creation = Creation::Failed {
                retry: Some(Request::Discover(session)),
                status: "会话已创建，暂时无法加载，点击重试",
            };
            return;
        };
        self.navigation.creation = Creation::Idle;
        if let Some(group) = self.navigation.creation_group.take() {
            self.move_session_to_group(index, Some(group), cx);
        }
        if open_from == Some(self.current) {
            self.open_navigation_session(index, window, cx);
            self.return_to_chat(window, cx);
        }
    }
}

use super::*;
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, mpsc},
    thread,
};

impl Desktop {
    // TestApp drains background requests after each window update. Serve them on a
    // separate thread and record even unexpected requests, including duplicate writes.
    pub(in crate::desktop) fn run_resource_scenario_for_tests(
        sessions: &[(Uuid, &str)],
        personal: bool,
        mut respond: impl FnMut(&str, &Value) -> (u16, Value) + Send + 'static,
        exercise: impl FnOnce(&mut TestAppWindow<Desktop>),
    ) -> Vec<(String, Value)> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop, stopped) = mpsc::channel::<()>();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            loop {
                let (mut stream, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        if stopped.recv_timeout(Duration::from_millis(1))
                            != Err(mpsc::RecvTimeoutError::Timeout)
                        {
                            return requests;
                        }
                        continue;
                    }
                    Err(e) => panic!("{e}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(&stream);
                let mut lines = reader.by_ref().lines();
                let line = lines.next().unwrap().unwrap();
                let route = line.rsplit_once(' ').unwrap().0;
                let mut length = 0;
                for header in lines {
                    let header = header.unwrap();
                    if header.is_empty() {
                        break;
                    }
                    if let Some(size) = header.to_ascii_lowercase().strip_prefix("content-length:")
                    {
                        length = size.trim().parse().unwrap();
                    }
                }
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes).unwrap();
                let body = if bytes.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_slice(&bytes).unwrap()
                };
                let (status, response) = respond(route, &body);
                requests.push((route.to_owned(), body));
                let response = response.to_string();
                write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        let root = tempfile::tempdir().unwrap();
        // The replay client preserves HTTP 409 for the production conflict decoders.
        let client = progress_replay!({ Client::local_replay_client(port) } else {
            Client::loopback_client_for_tests(port)
        });
        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| {
            ely_core::theme::Theme::init(cx);
            ely_core::forms::bind_keys(cx);
        });
        let mut view = app.open_window(|window, cx| {
            let mut desktop = Desktop::empty(window, cx);
            let (store, data) = NavigationStore::open(root.path()).unwrap();
            desktop.navigation.store = Some(store);
            desktop.navigation.data = data;
            let client = if personal {
                desktop.personal = Some(0);
                desktop.discovery = Some(client.clone());
                client.personal_client(true)
            } else {
                desktop.study_port = Some(port);
                client
            };
            for &(id, draft) in sessions {
                desktop.insert_session(
                    "测试".into(),
                    SessionOrigin::Online(client.clone(), id),
                    window,
                    cx,
                );
                let session = desktop.sessions.last_mut().unwrap();
                session.continuity = Continuity::open_online_for_tests(root.path(), port, id);
                session.ready = true;
                session.field.update(cx, |field, cx| {
                    field.set_disabled(false, cx);
                    field.set_text(draft, cx);
                });
            }
            desktop
        });
        exercise(&mut view);
        if personal {
            view.update(|app, _, _| {
                for session in &mut app.sessions {
                    session.continuity = Continuity::Unloaded;
                }
            });
            for &(id, draft) in sessions {
                let (_, saved) = state::StateStore::open(root.path(), port, id).unwrap();
                assert_eq!(saved.draft.text, draft);
            }
        }
        drop(stop);
        server.join().unwrap()
    }
}

use super::{Attachment, TRUNCATED, build_request, excerpt, extract};
use serde_json::json;
use std::fs;
use uuid::Uuid;

#[test]
fn confirmation_applies_only_to_visible_text() {
    let lines = format!("\n│ 第 1 行 · {}", "📈".repeat(3000));
    let name = "研报.csv";
    let preview = excerpt(name, &lines, "讨论").unwrap();
    assert!(preview.ends_with(TRUNCATED));
    let attachment = Attachment::Preview {
        name: name.into(),
        lines,
        confirmed: Some(preview.clone()),
    };
    let mut changed = "讨论📈".to_owned();
    assert!(!attachment.append_confirmed(&mut changed));
    assert_eq!(changed, "讨论📈");
    let mut text = "讨论".to_owned();
    assert!(attachment.append_confirmed(&mut text));
    assert_eq!(text, format!("讨论\n\n{preview}"));
    assert!((4095..=4096).contains(&text.encode_utf16().count()));
    assert_eq!(
        build_request(&text, None, None).unwrap(),
        json!({"text":text})
    );
}

#[test]
fn exact_limit_includes_filename_and_separators() {
    let name = "表.csv";
    let lines = "\n│ 第 1 行 · 📈";
    let preview = excerpt(name, lines, "").unwrap();
    let mut text = "a".repeat(4096 - 2 - preview.encode_utf16().count());
    assert_eq!(excerpt(name, lines, &text), Some(preview.clone()));
    assert!(excerpt(name, lines, &format!("{text}a")).is_none());
    let attachment = Attachment::Preview {
        name: name.into(),
        lines: lines.into(),
        confirmed: Some(preview.clone()),
    };
    assert!(attachment.append_confirmed(&mut text));
    assert_eq!(text.encode_utf16().count(), 4096);
    assert!(build_request(&text, None, None).is_ok());
    text.push('a');
    assert!(build_request(&text, None, None).is_err());
    text.clear();
    assert!(attachment.append_confirmed(&mut text));
    assert_eq!(text, preview);
}

#[test]
fn invalid_files_do_not_supply_context() {
    let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&root).unwrap();
    for (name, bytes) in [
        ("empty.csv", b"  \n".as_slice()),
        ("nul.csv", b"a\0b"),
        ("broken.csv", b"\xff"),
        ("list.png", b"/tmp/other.png"),
        ("other.bin", b"file"),
    ] {
        let path = root.join(name);
        fs::write(&path, bytes).unwrap();
        assert!(extract::extract(&path, || true).is_err(), "{name}");
    }
    fs::remove_dir_all(root).unwrap();
    for state in [
        Attachment::Reading(Default::default()),
        Attachment::Failed("error".into()),
        Attachment::Preview {
            name: "a.csv".into(),
            lines: "data".into(),
            confirmed: None,
        },
    ] {
        assert!(!state.can_send("问题"));
    }
}

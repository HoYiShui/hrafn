use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek},
    path::Path,
    process::{Command, Stdio},
};

use super::LIMIT;

fn run_tool(command: &mut Command) -> Result<Vec<u8>, String> {
    let output = command.output().map_err(|_| "无法启动本地提取工具")?;
    if !output.status.success() {
        return Err("文件损坏、加密或无法识别，请检查文件和本地提取工具".into());
    }
    Ok(output.stdout)
}

fn recognize_image(input: Stdio) -> Result<String, String> {
    let bytes = run_tool(
        Command::new("/opt/homebrew/bin/tesseract")
            .stdin(input)
            .args(["stdin", "stdout", "-l", concat!("chi_sim", "+", "eng")]),
    )?;
    String::from_utf8(bytes).map_err(|_| "无法解码 OCR 文本".into())
}

fn read_pdf_page(path: &Path, page: usize) -> Result<String, String> {
    let number = page.to_string();
    let range = ["-f", &number, "-l", &number];
    let bytes = run_tool(
        Command::new("/opt/homebrew/bin/pdftotext")
            .args(range)
            .args(["-layout", "-nopgbrk"])
            .arg(path)
            .arg("-"),
    )?;
    let text = String::from_utf8(bytes).map_err(|_| "无法解码 PDF 文本")?;
    if !text.trim().is_empty() {
        return Ok(text);
    }
    // Rasterize only pages without a text layer. Keep the scan off disk.
    let mut raster = Command::new("/opt/homebrew/bin/pdftoppm")
        .args(range)
        .args(["-singlefile", "-scale-to", "2400", "-png"])
        .arg(path)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动扫描页转换工具")?;
    let result = recognize_image(raster.stdout.take().unwrap().into());
    if !raster.wait().is_ok_and(|status| status.success()) {
        return Err("无法读取扫描页".into());
    }
    result
}

fn append_lines(output: &mut String, mut input: impl BufRead, source: &str) -> Result<(), String> {
    // A single physical CSV line can exceed available memory. Even at four bytes
    // per scalar this prefix already exceeds the entire message budget.
    const PREFIX: usize = 4 * (LIMIT + 1);
    let mut bytes = Vec::new();
    for i in 0.. {
        bytes.clear();
        let size = input
            .by_ref()
            .take(PREFIX as u64)
            .read_until(b'\n', &mut bytes)
            .map_err(|_| "读取附件失败")?;
        if size == 0 {
            break;
        }
        let line = match std::str::from_utf8(&bytes) {
            Ok(text) => text,
            Err(err) if size == PREFIX && err.error_len().is_none() => {
                std::str::from_utf8(&bytes[..err.valid_up_to()]).unwrap()
            }
            Err(_) => return Err("请使用 UTF-8 编码的文本文件".into()),
        }
        .trim_end_matches(['\r', '\n']);
        if line.contains('\0') {
            return Err("附件含空字符，无法作为文本读取".into());
        }
        let line = line.trim_start_matches('\u{feff}');
        if line.trim().is_empty() {
            if size == PREFIX && !bytes.ends_with(b"\n") {
                input.skip_until(b'\n').map_err(|_| "读取附件失败")?;
            }
            continue;
        }
        output.push_str(&format!("\n│ {source}第 {} 行 · ", i + 1));
        output.extend(line.chars().take(LIMIT + 1).map(|ch| match ch {
            '\t' => ' ',
            '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => '�',
            ch if ch.is_control() => '�',
            _ => ch,
        }));
        if output.encode_utf16().count() > LIMIT {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn extract(path: &Path, is_active: impl Fn() -> bool) -> Result<String, String> {
    read_attachment(path, is_active).map(|preview| preview.lines)
}

pub(super) struct Preview {
    pub lines: String,
    pub full: Option<Result<String, String>>,
}

pub(super) fn read_attachment(
    path: &Path,
    is_active: impl Fn() -> bool,
) -> Result<Preview, String> {
    let mut full = None;
    if !is_active() {
        return Err("已移除附件".into());
    }
    if !path.is_absolute() || !path.is_file() {
        return Err("请选择文件或输入有效的绝对路径".into());
    }
    let extension = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let mut output = String::new();
    let open = || File::open(path).map_err(|_| "文件无法打开，请检查权限");
    match extension.as_str() {
        "csv" | "tsv" | "txt" | "md" => {
            let mut file = open()?;
            let mut bytes = Vec::new();
            file.by_ref()
                .take(crate::api::MAX_MESSAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "读取附件失败")?;
            // Reuse the exact same bytes for the excerpt. Large files remain excerpt-only.
            append_lines(
                &mut output,
                BufReader::new(bytes.as_slice().chain(file)),
                "",
            )?;
            full = Some(super::validate_text(path, bytes));
        }
        "pdf" => {
            let info = run_tool(Command::new("/opt/homebrew/bin/pdfinfo").arg(path))?;
            let pages = String::from_utf8_lossy(&info)
                .lines()
                .find_map(|line| line.strip_prefix("Pages:")?.trim().parse::<usize>().ok())
                .ok_or("无法确定 PDF 页数")?;
            for page in 1..=pages {
                if !is_active() {
                    return Err("已移除附件".into());
                }
                let text = read_pdf_page(path, page)?;
                append_lines(&mut output, text.as_bytes(), &format!("第 {page} 页 "))?;
                if output.encode_utf16().count() > LIMIT {
                    break;
                }
            }
        }
        "png" | "jpg" | "jpeg" | "webp" | "tif" | "tiff" | "bmp" => {
            // Tesseract also accepts lists of file paths. Reject disguised text before OCR.
            let mut file = BufReader::new(open()?);
            let header = file.fill_buf().map_err(|_| "无法读取图片")?;
            if !(header.starts_with(b"\x89PNG\r\n\x1a\n")
                || header.starts_with(b"\xff\xd8\xff")
                || header.starts_with(b"II*\0")
                || header.starts_with(b"MM\0*")
                || header.starts_with(b"BM")
                || header.get(8..12) == Some(b"WEBP"))
            {
                return Err("图片格式无效".into());
            }
            let mut file = file.into_inner();
            file.rewind().map_err(|_| "无法读取图片")?;
            let text = recognize_image(file.into())?;
            append_lines(&mut output, text.as_bytes(), "OCR ")?;
        }
        _ => return Err("支持 CSV、TSV、PDF、TXT、MD、PNG、JPEG、WebP、TIFF、BMP".into()),
    }
    if output.is_empty() {
        return Err("未提取到可读文字".into());
    }
    Ok(Preview {
        lines: output,
        full,
    })
}

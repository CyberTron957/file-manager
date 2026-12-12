//! Everyday data and text chores people otherwise paste into websites:
//! CSV ↔ JSON ↔ Excel ↔ YAML, pretty/minify/validate, word counts, text
//! encoding and line endings, find & replace across files, and Markdown →
//! PDF/Word/HTML. Every tool writes a new file next to its source, except
//! find & replace, which edits in place and hands back (file, backup) pairs
//! for the undo journal.

use crate::util::{blocking, unique_dest};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::command;

fn ext_of(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn stem_of(p: &Path) -> String {
    p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Untitled".into())
}

fn dir_of(p: &Path) -> &Path {
    p.parent().unwrap_or(Path::new("/"))
}

fn name_of(p: &Path) -> String {
    p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Text decoding
// ---------------------------------------------------------------------------

/// Decode bytes as text: BOM first, then valid UTF-8, then chardetng's guess.
/// Returns (text, encoding name, had a BOM).
pub(crate) fn decode_text(bytes: &[u8]) -> (String, &'static str, bool) {
    if let Some((enc, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        let (text, _) = enc.decode_without_bom_handling(&bytes[bom_len..]);
        return (text.into_owned(), enc.name(), true);
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "UTF-8", false);
    }
    let mut det = chardetng::EncodingDetector::new();
    det.feed(bytes, true);
    let enc = det.guess(None, true);
    let (text, _) = enc.decode_without_bom_handling(bytes);
    (text.into_owned(), enc.name(), false)
}

fn read_text(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read \"{}\": {e}", name_of(path)))?;
    Ok(decode_text(&bytes).0)
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/// A sheet of cells with a header row; cells keep JSON types so numbers
/// survive the trip into Excel and back.
#[derive(Default, Debug, PartialEq)]
struct Table {
    name: String,
    header: Vec<String>,
    rows: Vec<Vec<Value>>,
}

/// Best-guess type for a CSV cell. Leading zeros ("007", ZIP codes) and
/// long digit runs (IDs, phone numbers) stay text — turning them into
/// numbers would silently corrupt them.
fn infer(cell: &str) -> Value {
    let t = cell.trim();
    if t.is_empty() {
        return Value::Null;
    }
    match t {
        "true" | "TRUE" | "True" => return Value::Bool(true),
        "false" | "FALSE" | "False" => return Value::Bool(false),
        _ => {}
    }
    let digits = t.trim_start_matches('-');
    let leading_zero = digits.len() > 1 && digits.starts_with('0') && !digits.starts_with("0.");
    if !leading_zero && digits.len() <= 15 && t == cell {
        if let Ok(i) = t.parse::<i64>() {
            return Value::from(i);
        }
        if t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | 'e' | 'E' | '+')) {
            if let Ok(f) = t.parse::<f64>() {
                if f.is_finite() {
                    return Value::from(f);
                }
            }
        }
    }
    Value::String(cell.to_string())
}

/// Pick the delimiter that splits the first line most consistently —
/// European spreadsheets save "CSV" with semicolons.
fn sniff_delimiter(text: &str) -> u8 {
    let sample: Vec<&str> = text.lines().take(10).collect();
    let mut best = (b',', 0usize);
    for d in [b',', b';', b'\t', b'|'] {
        let counts: Vec<usize> = sample.iter().map(|l| l.matches(d as char).count()).collect();
        let first = counts.first().copied().unwrap_or(0);
        if first == 0 {
            continue;
        }
        let consistent = counts.iter().filter(|&&c| c == first).count();
        let score = consistent * 100 + first;
        if score > best.1 {
            best = (d, score);
        }
    }
    best.0
}

fn read_csv(path: &Path, delimiter: Option<u8>) -> Result<Table, String> {
    let text = read_text(path)?;
    let delim = delimiter.unwrap_or_else(|| sniff_delimiter(&text));
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delim)
        .has_headers(false)
        .flexible(true)
        .from_reader(text.as_bytes());
    let mut header = Vec::new();
    let mut rows = Vec::new();
    for (i, rec) in rdr.records().enumerate() {
        let rec = rec.map_err(|e| format!("row {}: {e}", i + 1))?;
        if i == 0 {
            header = rec.iter().map(|s| s.trim().to_string()).collect();
        } else {
            rows.push(rec.iter().map(infer).collect());
        }
    }
    let width = rows.iter().map(Vec::len).max().unwrap_or(0).max(header.len());
    for i in header.len()..width {
        header.push(format!("Column {}", i + 1));
    }
    Ok(Table { name: stem_of(path), header, rows })
}

/// Excel serial date → "YYYY-MM-DD" (or with the time when it has one).
fn excel_date(serial: f64, is_1904: bool) -> String {
    let base = if is_1904 { 24107.0 } else { 25569.0 };
    let secs = ((serial - base) * 86400.0).round() as i64;
    match time::OffsetDateTime::from_unix_timestamp(secs) {
        Ok(dt) => {
            let date = format!("{:04}-{:02}-{:02}", dt.year(), dt.month() as u8, dt.day());
            if serial.fract().abs() < 1e-9 {
                date
            } else {
                format!("{date} {:02}:{:02}:{:02}", dt.hour(), dt.minute(), dt.second())
            }
        }
        Err(_) => serial.to_string(),
    }
}

fn cell_value(d: &calamine::Data) -> Value {
    use calamine::Data;
    match d {
        Data::Int(i) => Value::from(*i),
        Data::Float(f) => {
            if f.fract() == 0.0 && f.abs() < 9.0e15 {
                Value::from(*f as i64)
            } else {
                Value::from(*f)
            }
        }
        Data::String(s) => Value::String(s.clone()),
        Data::Bool(b) => Value::Bool(*b),
        Data::DateTime(dt) => {
            if dt.is_duration() {
                Value::from(dt.as_f64())
            } else {
                Value::String(excel_date(dt.as_f64(), false))
            }
        }
        Data::DateTimeIso(s) | Data::DurationIso(s) => Value::String(s.clone()),
        Data::Error(e) => Value::String(format!("#{e:?}")),
        Data::Empty => Value::Null,
    }
}

fn read_sheets(path: &Path) -> Result<Vec<Table>, String> {
    use calamine::Reader;
    let mut wb = calamine::open_workbook_auto(path).map_err(|e| format!("can't open spreadsheet: {e}"))?;
    let mut out = Vec::new();
    for name in wb.sheet_names() {
        let range = wb.worksheet_range(&name).map_err(|e| format!("sheet \"{name}\": {e}"))?;
        let mut rows = range.rows();
        let header: Vec<String> = match rows.next() {
            Some(r) => r
                .iter()
                .enumerate()
                .map(|(i, c)| match cell_value(c) {
                    Value::Null => format!("Column {}", i + 1),
                    Value::String(s) => s,
                    v => v.to_string(),
                })
                .collect(),
            None => continue,
        };
        let body: Vec<Vec<Value>> = rows
            .map(|r| r.iter().map(cell_value).collect::<Vec<_>>())
            .filter(|r| r.iter().any(|v| !v.is_null()))
            .collect();
        out.push(Table { name, header, rows: body });
    }
    if out.is_empty() {
        return Err("the spreadsheet is empty".into());
    }
    Ok(out)
}

/// Parse JSON, JSON Lines or YAML into one value.
fn read_value(path: &Path) -> Result<Value, String> {
    let text = read_text(path)?;
    match ext_of(path).as_str() {
        "yaml" | "yml" => serde_yaml_ng::from_str(&text).map_err(|e| format!("YAML: {e}")),
        "jsonl" | "ndjson" => text
            .lines()
            .enumerate()
            .filter(|(_, l)| !l.trim().is_empty())
            .map(|(i, l)| serde_json::from_str(l).map_err(|e| format!("line {}: {e}", i + 1)))
            .collect::<Result<Vec<Value>, String>>()
            .map(Value::Array),
        _ => serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("JSON: {e}")),
    }
}

/// Flatten a JSON value into rows: an array of objects becomes one row per
/// object (columns = every key seen, first-seen order); an array of arrays
/// uses its first row as the header; an object of objects gets a "key"
/// column; anything else is a single row.
fn value_to_table(v: &Value, name: &str) -> Table {
    let mut t = Table { name: name.to_string(), ..Default::default() };
    let items: Vec<(Option<String>, &Value)> = match v {
        Value::Array(a) => a.iter().map(|x| (None, x)).collect(),
        Value::Object(o) if o.values().all(|x| x.is_object()) && !o.is_empty() => {
            o.iter().map(|(k, x)| (Some(k.clone()), x)).collect()
        }
        other => vec![(None, other)],
    };
    if items.iter().all(|(_, x)| x.is_array()) && !items.is_empty() {
        let mut rows = items.iter().map(|(_, x)| x.as_array().cloned().unwrap_or_default());
        t.header = rows
            .next()
            .unwrap_or_default()
            .iter()
            .map(|c| c.as_str().map(str::to_string).unwrap_or_else(|| c.to_string()))
            .collect();
        t.rows = rows.collect();
        return t;
    }
    let keyed = items.iter().any(|(k, _)| k.is_some());
    if keyed {
        t.header.push("key".into());
    }
    for (_, x) in &items {
        match x {
            Value::Object(o) => {
                for k in o.keys() {
                    if !t.header.contains(k) {
                        t.header.push(k.clone());
                    }
                }
            }
            _ if !t.header.iter().any(|h| h == "value") => t.header.push("value".into()),
            _ => {}
        }
    }
    for (k, x) in &items {
        let row = t
            .header
            .iter()
            .map(|h| {
                if keyed && h == "key" {
                    return k.clone().map(Value::String).unwrap_or(Value::Null);
                }
                match x {
                    Value::Object(o) => o.get(h).cloned().unwrap_or(Value::Null),
                    other if h == "value" => (*other).clone(),
                    _ => Value::Null,
                }
            })
            .collect();
        t.rows.push(row);
    }
    t
}

fn table_to_value(t: &Table) -> Value {
    Value::Array(
        t.rows
            .iter()
            .map(|r| {
                let mut o = Map::new();
                for (i, h) in t.header.iter().enumerate() {
                    o.insert(h.clone(), r.get(i).cloned().unwrap_or(Value::Null));
                }
                Value::Object(o)
            })
            .collect(),
    )
}

/// A cell as plain text for CSV: strings verbatim, nested values as JSON.
fn cell_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn write_csv(t: &Table, dest: &Path, delim: u8) -> Result<(), String> {
    let mut w = csv::WriterBuilder::new().delimiter(delim).flexible(true).from_path(dest).map_err(|e| e.to_string())?;
    w.write_record(&t.header).map_err(|e| e.to_string())?;
    for r in &t.rows {
        w.write_record(r.iter().map(cell_text)).map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())
}

/// Excel caps sheet names at 31 chars and bans `[]:*?/\`.
fn sheet_name(name: &str, used: &mut Vec<String>) -> String {
    let clean: String = name.chars().filter(|c| !"[]:*?/\\".contains(*c)).take(31).collect();
    let base = if clean.trim().is_empty() { "Sheet".to_string() } else { clean };
    let mut n = base.clone();
    let mut i = 2;
    while used.iter().any(|u| u.eq_ignore_ascii_case(&n)) {
        let suffix = format!(" {i}");
        n = format!("{}{suffix}", base.chars().take(31 - suffix.len()).collect::<String>());
        i += 1;
    }
    used.push(n.clone());
    n
}

fn write_xlsx(tables: &[Table], dest: &Path) -> Result<(), String> {
    use rust_xlsxwriter::{Format, Workbook};
    let mut wb = Workbook::new();
    let bold = Format::new().set_bold();
    let mut used = Vec::new();
    for t in tables {
        let ws = wb.add_worksheet();
        ws.set_name(sheet_name(&t.name, &mut used)).map_err(|e| e.to_string())?;
        for (c, h) in t.header.iter().enumerate().take(16_384) {
            ws.write_string_with_format(0, c as u16, h, &bold).map_err(|e| e.to_string())?;
        }
        for (r, row) in t.rows.iter().enumerate().take(1_048_575) {
            let r = r as u32 + 1;
            for (c, v) in row.iter().enumerate().take(16_384) {
                let c = c as u16;
                match v {
                    Value::Null => continue,
                    Value::Bool(b) => ws.write_boolean(r, c, *b),
                    Value::Number(n) => ws.write_number(r, c, n.as_f64().unwrap_or(0.0)),
                    Value::String(s) => ws.write_string(r, c, s),
                    other => ws.write_string(r, c, other.to_string()),
                }
                .map_err(|e| e.to_string())?;
            }
        }
        if !t.header.is_empty() {
            ws.set_freeze_panes(1, 0).map_err(|e| e.to_string())?;
        }
        ws.autofit();
    }
    wb.save(dest).map_err(|e| e.to_string())
}

fn write_json(v: &Value, dest: &Path) -> Result<(), String> {
    let s = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    std::fs::write(dest, s + "\n").map_err(|e| e.to_string())
}

fn write_yaml(v: &Value, dest: &Path) -> Result<(), String> {
    let s = serde_yaml_ng::to_string(v).map_err(|e| e.to_string())?;
    std::fs::write(dest, s).map_err(|e| e.to_string())
}

const TABLE_EXTS: &[&str] = &["csv", "tsv", "txt"];
const SHEET_EXTS: &[&str] = &["xlsx", "xlsm", "xls", "xlsb", "ods"];
const VALUE_EXTS: &[&str] = &["json", "jsonl", "ndjson", "yaml", "yml"];

fn convert_one(path: &Path, to: &str) -> Result<Vec<PathBuf>, String> {
    let ext = ext_of(path);
    let dir = dir_of(path);
    let stem = stem_of(path);
    if ext == to || (to == "yaml" && ext == "yml") {
        return Err(format!("\"{}\" is already {}", name_of(path), to.to_uppercase()));
    }
    let tables: Vec<Table> = if TABLE_EXTS.contains(&ext.as_str()) {
        vec![read_csv(path, (ext == "tsv").then_some(b'\t'))?]
    } else if SHEET_EXTS.contains(&ext.as_str()) {
        read_sheets(path)?
    } else if VALUE_EXTS.contains(&ext.as_str()) {
        let v = read_value(path)?;
        // JSON ↔ YAML keeps the full structure; only tables flatten.
        match to {
            "json" => {
                let dest = unique_dest(dir, &format!("{stem}.json"));
                write_json(&v, &dest)?;
                return Ok(vec![dest]);
            }
            "yaml" => {
                let dest = unique_dest(dir, &format!("{stem}.yaml"));
                write_yaml(&v, &dest)?;
                return Ok(vec![dest]);
            }
            _ => vec![value_to_table(&v, &stem)],
        }
    } else {
        return Err(format!("can't read \"{}\" as data", name_of(path)));
    };

    let multi = tables.len() > 1;
    let mut outs = Vec::new();
    match to {
        "xlsx" => {
            let dest = unique_dest(dir, &format!("{stem}.xlsx"));
            write_xlsx(&tables, &dest)?;
            outs.push(dest);
        }
        "csv" | "tsv" => {
            // One file per sheet — CSV has no notion of tabs.
            for t in &tables {
                let name = if multi { format!("{stem} - {}.{to}", t.name) } else { format!("{stem}.{to}") };
                let dest = unique_dest(dir, &name);
                write_csv(t, &dest, if to == "tsv" { b'\t' } else { b',' })?;
                outs.push(dest);
            }
        }
        "json" | "yaml" => {
            let v = if multi {
                Value::Object(tables.iter().map(|t| (t.name.clone(), table_to_value(t))).collect())
            } else {
                table_to_value(&tables[0])
            };
            let dest = unique_dest(dir, &format!("{stem}.{to}"));
            if to == "json" { write_json(&v, &dest)? } else { write_yaml(&v, &dest)? }
            outs.push(dest);
        }
        other => return Err(format!("unknown format \"{other}\"")),
    }
    Ok(outs)
}

/// Convert each file to `to` (csv | tsv | json | yaml | xlsx). Returns the
/// new files; a workbook with several sheets becomes several CSVs.
#[command]
pub async fn data_convert(paths: Vec<String>, to: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let mut outs = Vec::new();
        let mut errs = Vec::new();
        for p in &paths {
            match convert_one(Path::new(p), &to) {
                Ok(v) => outs.extend(v.into_iter().map(|p| p.to_string_lossy().to_string())),
                Err(e) => errs.push(e),
            }
        }
        if outs.is_empty() && !errs.is_empty() {
            return Err(errs.join("; "));
        }
        Ok(outs)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePreview {
    pub sheets: Vec<String>,
    pub header: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
}

/// The first `limit` rows of a CSV/TSV/spreadsheet/JSON array for a quick
/// look before converting.
#[command]
pub async fn data_preview(path: String, sheet: Option<usize>, limit: Option<usize>) -> Result<TablePreview, String> {
    blocking(move || {
        let p = Path::new(&path);
        let ext = ext_of(p);
        let tables = if SHEET_EXTS.contains(&ext.as_str()) {
            read_sheets(p)?
        } else if VALUE_EXTS.contains(&ext.as_str()) {
            vec![value_to_table(&read_value(p)?, &stem_of(p))]
        } else {
            vec![read_csv(p, (ext == "tsv").then_some(b'\t'))?]
        };
        let t = tables.get(sheet.unwrap_or(0)).unwrap_or(&tables[0]);
        let limit = limit.unwrap_or(200);
        Ok(TablePreview {
            sheets: tables.iter().map(|t| t.name.clone()).collect(),
            header: t.header.clone(),
            rows: t.rows.iter().take(limit).map(|r| r.iter().map(cell_text).collect()).collect(),
            total_rows: t.rows.len(),
        })
    })
    .await
}

// ---------------------------------------------------------------------------
// Format / minify / validate
// ---------------------------------------------------------------------------

fn sort_keys(v: &mut Value) {
    match v {
        Value::Object(o) => {
            let mut entries: Vec<(String, Value)> = std::mem::take(o).into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            for (k, mut x) in entries {
                sort_keys(&mut x);
                o.insert(k, x);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(sort_keys),
        _ => {}
    }
}

fn xmllint(args: &[&str], path: &Path) -> Result<Vec<u8>, String> {
    let out = Command::new("xmllint").args(args).arg(path).output().map_err(|e| format!("xmllint: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(err.lines().take(3).collect::<Vec<_>>().join("\n"));
    }
    Ok(out.stdout)
}

/// Re-indent (`pretty`), compact (`minify`) or alphabetize keys (`sort`)
/// for JSON, YAML or XML. Writes "<stem> formatted.<ext>".
#[command]
pub async fn data_format(path: String, mode: String) -> Result<String, String> {
    blocking(move || {
        let p = Path::new(&path);
        let ext = ext_of(p);
        let suffix = match mode.as_str() {
            "minify" => "minified",
            "sort" => "sorted",
            _ => "formatted",
        };
        let dest = unique_dest(dir_of(p), &format!("{} {suffix}.{ext}", stem_of(p)));
        let bytes: Vec<u8> = match ext.as_str() {
            "xml" | "plist" | "svg" | "xhtml" => {
                if mode == "minify" {
                    xmllint(&["--noblanks"], p)?
                } else {
                    xmllint(&["--format"], p)?
                }
            }
            "jsonl" | "ndjson" => {
                let Value::Array(items) = read_value(p)? else { unreachable!() };
                let mut s = String::new();
                for mut it in items {
                    if mode == "sort" {
                        sort_keys(&mut it);
                    }
                    s.push_str(&serde_json::to_string(&it).map_err(|e| e.to_string())?);
                    s.push('\n');
                }
                s.into_bytes()
            }
            "yaml" | "yml" => {
                let mut v = read_value(p)?;
                if mode == "sort" {
                    sort_keys(&mut v);
                }
                if mode == "minify" {
                    // Flow-style YAML is valid JSON; the most compact form.
                    (serde_json::to_string(&v).map_err(|e| e.to_string())? + "\n").into_bytes()
                } else {
                    serde_yaml_ng::to_string(&v).map_err(|e| e.to_string())?.into_bytes()
                }
            }
            _ => {
                let mut v = read_value(p)?;
                if mode == "sort" {
                    sort_keys(&mut v);
                }
                let s = if mode == "minify" {
                    serde_json::to_string(&v)
                } else {
                    serde_json::to_string_pretty(&v)
                }
                .map_err(|e| e.to_string())?;
                (s + "\n").into_bytes()
            }
        };
        std::fs::write(&dest, bytes).map_err(|e| e.to_string())?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    pub ok: bool,
    pub kind: String,
    pub message: String,
    pub line: Option<usize>,
    pub column: Option<usize>,
    /// The offending line, for showing the error in context.
    pub excerpt: Option<String>,
}

fn validate_text(text: &str, ext: &str) -> Validation {
    let excerpt = |line: Option<usize>| line.and_then(|l| text.lines().nth(l.saturating_sub(1)).map(|s| s.chars().take(200).collect()));
    let kind = match ext {
        "yaml" | "yml" => "YAML",
        "csv" | "tsv" => "CSV",
        "jsonl" | "ndjson" => "JSON Lines",
        _ => "JSON",
    }
    .to_string();
    let fail = |message: String, line: Option<usize>, column: Option<usize>| Validation {
        ok: false,
        kind: kind.clone(),
        message,
        line,
        column,
        excerpt: excerpt(line),
    };
    let summary: String;
    match ext {
        "yaml" | "yml" => match serde_yaml_ng::from_str::<Value>(text) {
            Ok(v) => summary = describe(&v),
            Err(e) => {
                let loc = e.location();
                return fail(e.to_string(), loc.as_ref().map(|l| l.line()), loc.as_ref().map(|l| l.column()));
            }
        },
        "jsonl" | "ndjson" => {
            let mut n = 0;
            for (i, l) in text.lines().enumerate() {
                if l.trim().is_empty() {
                    continue;
                }
                if let Err(e) = serde_json::from_str::<Value>(l) {
                    return fail(e.to_string(), Some(i + 1), Some(e.column()));
                }
                n += 1;
            }
            summary = format!("{n} records");
        }
        "csv" | "tsv" => {
            let delim = if ext == "tsv" { b'\t' } else { sniff_delimiter(text) };
            let mut rdr = csv::ReaderBuilder::new().delimiter(delim).has_headers(false).flexible(true).from_reader(text.as_bytes());
            let mut width = None;
            let mut n = 0;
            for rec in rdr.records() {
                let rec = match rec {
                    Ok(r) => r,
                    Err(e) => {
                        let line = e.position().map(|p| p.line() as usize);
                        return fail(e.to_string(), line, None);
                    }
                };
                let line = rec.position().map(|p| p.line() as usize);
                match width {
                    None => width = Some(rec.len()),
                    Some(w) if w != rec.len() => {
                        return fail(format!("row has {} fields, the header has {w}", rec.len()), line, None);
                    }
                    _ => {}
                }
                n += 1;
            }
            summary = format!("{} rows × {} columns", n.max(1) - 1, width.unwrap_or(0));
        }
        _ => match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
            Ok(v) => summary = describe(&v),
            Err(e) => return fail(e.to_string(), Some(e.line()), Some(e.column())),
        },
    }
    Validation { ok: true, kind, message: format!("Valid — {summary}"), line: None, column: None, excerpt: None }
}

fn describe(v: &Value) -> String {
    match v {
        Value::Array(a) => format!("array of {} items", a.len()),
        Value::Object(o) => format!("object with {} keys", o.len()),
        other => format!("a single {}", match other {
            Value::String(_) => "string",
            Value::Number(_) => "number",
            Value::Bool(_) => "boolean",
            _ => "null",
        }),
    }
}

/// Check JSON, JSON Lines, YAML, CSV or XML and point at the first problem.
#[command]
pub async fn data_validate(path: String) -> Result<Validation, String> {
    blocking(move || {
        let p = Path::new(&path);
        let ext = ext_of(p);
        if matches!(ext.as_str(), "xml" | "plist" | "svg" | "xhtml") {
            return Ok(match xmllint(&["--noout"], p) {
                Ok(_) => Validation { ok: true, kind: "XML".into(), message: "Valid — well-formed XML".into(), line: None, column: None, excerpt: None },
                Err(e) => {
                    // "file.xml:12: parser error : ..." → line 12.
                    let line = e.split(':').nth(1).and_then(|s| s.trim().parse().ok());
                    let msg = e.lines().next().unwrap_or("").splitn(3, ':').nth(2).unwrap_or(&e).trim().to_string();
                    Validation { ok: false, kind: "XML".into(), message: msg, line, column: None, excerpt: e.lines().nth(1).map(str::to_string) }
                }
            });
        }
        Ok(validate_text(&read_text(p)?, &ext))
    })
    .await
}

// ---------------------------------------------------------------------------
// Word count
// ---------------------------------------------------------------------------

#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextStats {
    pub path: String,
    pub words: usize,
    pub characters: usize,
    pub characters_no_spaces: usize,
    pub lines: usize,
    pub paragraphs: usize,
    pub sentences: usize,
    /// At ~238 words a minute.
    pub reading_minutes: f64,
    pub error: Option<String>,
}

fn stats_of(text: &str) -> TextStats {
    let words = text.split_whitespace().filter(|w| w.chars().any(char::is_alphanumeric)).count();
    let mut paragraphs = 0;
    let mut in_para = false;
    for l in text.lines() {
        if l.trim().is_empty() {
            in_para = false;
        } else if !in_para {
            paragraphs += 1;
            in_para = true;
        }
    }
    // No blank lines at all: one paragraph per line, as word processors save
    // it, except that hard-wrapped prose (lines ending mid-sentence) is joined.
    if paragraphs == 1 {
        let ends = |l: &str| l.trim_end().ends_with(['.', '!', '?', ':', '…', '"', '”', '\'', '’', ')', '。', '！', '？']);
        let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
        if lines.len() > 1 {
            paragraphs = lines.iter().enumerate().filter(|(i, l)| ends(l) || *i == lines.len() - 1).count();
        }
    }
    // A sentence ends at . ! ? (or runs of them) followed by space or EOF.
    let chars: Vec<char> = text.chars().collect();
    let mut sentences = 0;
    for (i, c) in chars.iter().enumerate() {
        if matches!(c, '.' | '!' | '?' | '。' | '！' | '？') {
            let next = chars.get(i + 1);
            let ends = next.is_none_or(|n| n.is_whitespace() || matches!(n, '"' | '\'' | ')' | '”' | '’'));
            let prev_word = i > 0 && chars[i - 1].is_alphanumeric();
            if ends && prev_word {
                sentences += 1;
            }
        }
    }
    if sentences == 0 && words > 0 {
        sentences = 1;
    }
    TextStats {
        words,
        characters: chars.len(),
        characters_no_spaces: chars.iter().filter(|c| !c.is_whitespace()).count(),
        lines: if text.is_empty() { 0 } else { text.lines().count() },
        paragraphs,
        sentences,
        reading_minutes: (words as f64 / 238.0 * 10.0).round() / 10.0,
        ..Default::default()
    }
}

/// Words, characters, sentences, reading time — for text, Markdown, Word,
/// RTF, Pages-exported and PDF documents.
#[command]
pub async fn text_stats(paths: Vec<String>) -> Result<Vec<TextStats>, String> {
    blocking(move || {
        Ok(paths
            .into_iter()
            .map(|p| match crate::docs::doc_to_text(Path::new(&p)) {
                Ok(text) => TextStats { path: p, ..stats_of(&text) },
                Err(e) => TextStats { path: p, error: Some(e), ..Default::default() },
            })
            .collect())
    })
    .await
}

// ---------------------------------------------------------------------------
// Encoding and line endings
// ---------------------------------------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextInfo {
    pub encoding: String,
    pub bom: bool,
    /// "lf" | "crlf" | "cr" | "mixed" | "none"
    pub line_endings: String,
    pub lines: usize,
    pub binary: bool,
}

fn line_endings(text: &str) -> &'static str {
    let crlf = text.matches("\r\n").count();
    let cr = text.matches('\r').count() - crlf;
    let lf = text.matches('\n').count() - crlf;
    match ((crlf > 0) as u8 + (cr > 0) as u8 + (lf > 0) as u8, crlf > 0, cr > 0) {
        (0, _, _) => "none",
        (1, true, _) => "crlf",
        (1, _, true) => "cr",
        (1, _, _) => "lf",
        _ => "mixed",
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    // UTF-16 text is full of NULs, so only call it binary without a BOM.
    encoding_rs::Encoding::for_bom(bytes).is_none() && bytes.iter().take(8000).any(|&b| b == 0)
}

#[command]
pub async fn text_info(path: String) -> Result<TextInfo, String> {
    blocking(move || {
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        if looks_binary(&bytes) {
            return Ok(TextInfo { encoding: "binary".into(), bom: false, line_endings: "none".into(), lines: 0, binary: true });
        }
        let (text, enc, bom) = decode_text(&bytes);
        Ok(TextInfo {
            encoding: enc.to_string(),
            bom,
            line_endings: line_endings(&text).to_string(),
            lines: text.lines().count(),
            binary: false,
        })
    })
    .await
}

fn normalize_endings(text: &str, to: &str) -> String {
    let lf = text.replace("\r\n", "\n").replace('\r', "\n");
    match to {
        "crlf" => lf.replace('\n', "\r\n"),
        "cr" => lf.replace('\n', "\r"),
        _ => lf,
    }
}

/// Encode `text` as `label`; UTF-16 by hand since encoding_rs only decodes it.
fn encode_as(text: &str, label: &str, bom: bool) -> Result<Vec<u8>, String> {
    let l = label.to_ascii_lowercase();
    let mut out = Vec::new();
    match l.as_str() {
        "utf-16le" | "utf-16" => {
            if bom {
                out.extend([0xFF, 0xFE]);
            }
            text.encode_utf16().for_each(|u| out.extend(u.to_le_bytes()));
        }
        "utf-16be" => {
            if bom {
                out.extend([0xFE, 0xFF]);
            }
            text.encode_utf16().for_each(|u| out.extend(u.to_be_bytes()));
        }
        _ => {
            let enc = encoding_rs::Encoding::for_label(l.as_bytes()).ok_or_else(|| format!("unknown encoding \"{label}\""))?;
            if enc == encoding_rs::UTF_8 {
                if bom {
                    out.extend([0xEF, 0xBB, 0xBF]);
                }
                out.extend(text.as_bytes());
            } else {
                let (bytes, _, lossy) = enc.encode(text);
                if lossy {
                    return Err(format!("some characters can't be written in {} — pick UTF-8", enc.name()));
                }
                out.extend(bytes.iter());
            }
        }
    }
    Ok(out)
}

/// Re-save text as another encoding and/or with other line endings.
/// `from` overrides the detected source encoding (for mis-detected files).
/// Writes "<stem> (<ENCODING>).<ext>".
#[command]
pub async fn text_convert(
    paths: Vec<String>,
    encoding: Option<String>,
    line_endings: Option<String>,
    from: Option<String>,
    bom: Option<bool>,
) -> Result<Vec<String>, String> {
    blocking(move || {
        let mut outs = Vec::new();
        let mut errs = Vec::new();
        for path in &paths {
            let r = (|| -> Result<PathBuf, String> {
                let p = Path::new(path);
                let bytes = std::fs::read(p).map_err(|e| e.to_string())?;
                if looks_binary(&bytes) {
                    return Err(format!("\"{}\" isn't a text file", name_of(p)));
                }
                let (text, detected, had_bom) = match from.as_deref() {
                    Some(f) => {
                        let enc = encoding_rs::Encoding::for_label(f.as_bytes()).ok_or_else(|| format!("unknown encoding \"{f}\""))?;
                        let (t, _, _) = enc.decode(&bytes);
                        (t.into_owned(), enc.name(), false)
                    }
                    None => decode_text(&bytes),
                };
                let text = match line_endings.as_deref() {
                    Some(le) => normalize_endings(&text, le),
                    None => text,
                };
                let target = encoding.clone().unwrap_or_else(|| detected.to_string());
                let out = encode_as(&text, &target, bom.unwrap_or(had_bom && target.eq_ignore_ascii_case(detected)))?;
                let tag = match (&encoding, &line_endings) {
                    (Some(e), _) => e.to_uppercase(),
                    (None, Some(le)) => le.to_uppercase(),
                    _ => "converted".into(),
                };
                let ext = ext_of(p);
                let name = if ext.is_empty() { format!("{} ({tag})", stem_of(p)) } else { format!("{} ({tag}).{ext}", stem_of(p)) };
                let dest = unique_dest(dir_of(p), &name);
                std::fs::write(&dest, out).map_err(|e| e.to_string())?;
                Ok(dest)
            })();
            match r {
                Ok(d) => outs.push(d.to_string_lossy().to_string()),
                Err(e) => errs.push(e),
            }
        }
        if outs.is_empty() && !errs.is_empty() {
            return Err(errs.join("; "));
        }
        Ok(outs)
    })
    .await
}

// ---------------------------------------------------------------------------
// Find & replace across files
// ---------------------------------------------------------------------------

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceSpec {
    pub find: String,
    #[serde(default)]
    pub replace: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    /// Comma/space separated extensions to include ("md, txt"); empty = all text.
    #[serde(default)]
    pub extensions: String,
    #[serde(default)]
    pub include_hidden: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceHit {
    pub line: usize,
    pub before: String,
    pub after: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceFile {
    pub path: String,
    pub count: usize,
    /// Up to five sample lines.
    pub hits: Vec<ReplaceHit>,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceResult {
    pub files: Vec<ReplaceFile>,
    pub total: usize,
    pub scanned: usize,
    /// Binary, huge or non-UTF-8 files left alone.
    pub skipped: usize,
    /// After `apply`: (file, backup) pairs for the undo journal.
    pub swap: Vec<(String, String)>,
    pub truncated: bool,
}

const MAX_FILE: u64 = 20 * 1024 * 1024;
const MAX_SCAN: usize = 20_000;
const SKIP_DIRS: &[&str] = &["node_modules", ".git", "target", "build", "dist", ".svn", ".hg", "__pycache__", ".venv"];

fn build_regex(spec: &ReplaceSpec) -> Result<regex::Regex, String> {
    if spec.find.is_empty() {
        return Err("type something to find".into());
    }
    let mut pat = if spec.regex { spec.find.clone() } else { regex::escape(&spec.find) };
    if spec.whole_word {
        pat = format!(r"\b(?:{pat})\b");
    }
    regex::RegexBuilder::new(&pat)
        .case_insensitive(!spec.case_sensitive)
        .multi_line(true)
        .build()
        .map_err(|e| format!("invalid pattern: {e}"))
}

fn collect_files(roots: &[String], spec: &ReplaceSpec, out: &mut Vec<PathBuf>) {
    let exts: Vec<String> = spec
        .extensions
        .split(|c: char| c == ',' || c.is_whitespace())
        .map(|s| s.trim().trim_start_matches("*.").trim_start_matches('.').to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let wanted = |p: &Path| exts.is_empty() || exts.contains(&ext_of(p));
    let mut stack: Vec<PathBuf> = roots.iter().map(PathBuf::from).collect();
    while let Some(p) = stack.pop() {
        if out.len() >= MAX_SCAN {
            return;
        }
        let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
        if meta.is_dir() {
            let Ok(rd) = std::fs::read_dir(&p) else { continue };
            let mut kids: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            kids.sort();
            for k in kids.into_iter().rev() {
                let name = name_of(&k);
                let hidden = name.starts_with('.');
                if (hidden && !spec.include_hidden) || (k.is_dir() && SKIP_DIRS.contains(&name.as_str())) {
                    continue;
                }
                stack.push(k);
            }
        } else if meta.is_file() && wanted(&p) {
            out.push(p);
        }
    }
}

fn clip(s: &str, max: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= max {
        t.to_string()
    } else {
        format!("{}…", t.chars().take(max).collect::<String>())
    }
}

fn backup_root() -> Result<PathBuf, String> {
    #[cfg(not(test))]
    let base = dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join("com.filemanager.replace-backups");
    #[cfg(test)]
    let base = std::env::temp_dir();
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let dir = tempfile::Builder::new().prefix("replace-").tempdir_in(base).map_err(|e| e.to_string())?;
    crate::util::safe::sync_parent(dir.path()).map_err(|e| e.to_string())?;
    Ok(dir.keep())
}

/// Delete backup folders older than two weeks.
#[cfg(not(test))]
fn prune_backups() {
    let Some(base) = dirs::cache_dir().map(|c| c.join("com.filemanager.replace-backups")) else { return };
    let Ok(rd) = std::fs::read_dir(&base) else { return };
    let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(14 * 86400);
    for e in rd.flatten() {
        if e.metadata().and_then(|m| m.modified()).map(|t| t < cutoff).unwrap_or(false) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

fn replace_impl(roots: &[String], spec: &ReplaceSpec, apply: bool, only: Option<&[String]>) -> Result<ReplaceResult, String> {
    let re = build_regex(spec)?;
    let mut files = Vec::new();
    collect_files(roots, spec, &mut files);
    let mut res = ReplaceResult { truncated: files.len() >= MAX_SCAN, ..Default::default() };
    let backups = if apply { Some(backup_root()?) } else { None };
    for (idx, f) in files.iter().enumerate() {
        let fs = f.to_string_lossy().to_string();
        if let Some(only) = only {
            if !only.contains(&fs) {
                continue;
            }
        }
        res.scanned += 1;
        let Ok(meta) = std::fs::metadata(f) else { continue };
        if meta.len() > MAX_FILE {
            res.skipped += 1;
            continue;
        }
        let Ok(bytes) = std::fs::read(f) else {
            res.skipped += 1;
            continue;
        };
        // Only plain UTF-8 text — rewriting another encoding could mangle it.
        if bytes.iter().take(8000).any(|&b| b == 0) {
            res.skipped += 1;
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            res.skipped += 1;
            continue;
        };
        let count = re.find_iter(text).count();
        if count == 0 {
            continue;
        }
        let mut hits = Vec::new();
        let mut last_line = usize::MAX;
        for m in re.find_iter(text) {
            if hits.len() >= 5 {
                break;
            }
            let line_no = text[..m.start()].matches('\n').count() + 1;
            if line_no == last_line {
                continue;
            }
            last_line = line_no;
            let ls = text[..m.start()].rfind('\n').map(|i| i + 1).unwrap_or(0);
            let le = text[m.end()..].find('\n').map(|i| m.end() + i).unwrap_or(text.len());
            let line = &text[ls..le];
            let after = if spec.regex { re.replace_all(line, spec.replace.as_str()) } else { re.replace_all(line, regex::NoExpand(&spec.replace)) };
            hits.push(ReplaceHit { line: line_no, before: clip(line, 160), after: clip(&after, 160) });
        }
        if let Some(dir) = &backups {
            let new = if spec.regex { re.replace_all(text, spec.replace.as_str()) } else { re.replace_all(text, regex::NoExpand(&spec.replace)) };
            let backup = crate::util::safe::backup(dir, &format!("{idx}-"), &bytes)
                .map_err(|e| format!("backup failed: {e}"))?;
            crate::util::safe::replace_bytes(f, &meta, new.as_bytes())
                .map_err(|e| format!("{}: {e}", name_of(f)))?;
            res.swap.push((fs.clone(), backup.to_string_lossy().to_string()));
        }
        res.total += count;
        res.files.push(ReplaceFile { path: fs, count, hits });
    }
    #[cfg(not(test))]
    if apply {
        prune_backups();
    }
    Ok(res)
}

/// Search `paths` (files or folders, recursively) for `spec.find`. With
/// `apply`, rewrite the matching files (optionally only those in `only`)
/// after backing each one up; the result's `swap` pairs undo it.
#[command]
pub async fn replace_in_files(paths: Vec<String>, spec: ReplaceSpec, apply: bool, only: Option<Vec<String>>) -> Result<ReplaceResult, String> {
    blocking(move || replace_impl(&paths, &spec, apply, only.as_deref())).await
}

// ---------------------------------------------------------------------------
// Markdown and rich text → PDF / Word / HTML
// ---------------------------------------------------------------------------

const PRINT_CSS: &str = r#"
body { font-family: -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.45; color: #1d1d1f; }
h1 { font-size: 22pt; margin: 0 0 10pt; }
h2 { font-size: 17pt; margin: 16pt 0 8pt; }
h3 { font-size: 14pt; margin: 14pt 0 6pt; }
h4, h5, h6 { font-size: 12pt; margin: 12pt 0 6pt; }
p, ul, ol, blockquote, pre, table { margin: 0 0 9pt; }
code, pre { font-family: Menlo, Monaco, monospace; font-size: 9.5pt; }
code { background-color: #f2f2f4; }
pre { background-color: #f5f5f7; padding: 8pt; }
blockquote { color: #555; border-left: 3px solid #ccc; padding-left: 10pt; margin-left: 0; }
table { border-collapse: collapse; }
th, td { border: 1px solid #ccc; padding: 4pt 7pt; text-align: left; }
th { background-color: #f2f2f4; }
a { color: #0066cc; }
hr { border: 0; border-top: 1px solid #ccc; }
img { max-width: 100%; }
"#;

const SCREEN_CSS: &str = r#"
body { max-width: 760px; margin: 40px auto; padding: 0 20px; }
@media (prefers-color-scheme: dark) {
  body { background: #1e1e1e; color: #e6e6e6; }
  code, pre, th { background-color: #2a2a2c !important; }
  a { color: #4da3ff; }
}
"#;

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// A standalone page around rendered Markdown. `base` lets relative image
/// links resolve against the Markdown file's folder.
fn html_page(title: &str, body: &str, base: &Path, screen: bool) -> String {
    let base_url = format!("file://{}/", urlencoding::encode(&base.to_string_lossy()).replace("%2F", "/"));
    format!(
        "<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n{}<style>{}{}</style>\n</head>\n<body>\n{}\n</body>\n</html>\n",
        escape_html(title),
        if screen { String::new() } else { format!("<base href=\"{base_url}\">\n") },
        PRINT_CSS,
        if screen { SCREEN_CSS } else { "" },
        body
    )
}

struct TempPath(PathBuf);
impl Drop for TempPath {
    fn drop(&mut self) {
        if self.0.is_dir() {
            let _ = std::fs::remove_dir_all(&self.0);
        } else {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn temp_path(ext: &str) -> TempPath {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    TempPath(std::env::temp_dir().join(format!("fm-rich-{}-{n}.{ext}", std::process::id())))
}

/// `textutil -convert <format>` from any format it reads (HTML, Word,
/// RTF, ODT, WebArchive) into `dest`.
fn textutil(src: &Path, format: &str, dest: &Path) -> Result<(), String> {
    let out = Command::new("textutil")
        .args(["-convert", format, "-output"])
        .arg(dest)
        .arg(src)
        .output()
        .map_err(|e| format!("textutil: {e}"))?;
    if !out.status.success() || !dest.exists() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("conversion failed{}", if err.trim().is_empty() { String::new() } else { format!(": {}", err.trim()) }));
    }
    Ok(())
}

/// Lay styled text out on pages and write a PDF — keeps fonts, headings,
/// lists, tables and images that the plain-text CUPS route throws away.
/// `src` is anything textutil reads; it goes through RTFD (which keeps
/// images) and AppKit's text system, off the main thread.
pub(crate) fn rich_to_pdf(src: &Path, dest: &Path) -> Result<PathBuf, String> {
    let rtfd = temp_path("rtfd");
    textutil(src, "rtfd", &rtfd.0)?;
    imp::layout_pdf(&rtfd.0, dest)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::AllocAnyThread;
    use objc2_app_kit::{NSAttributedStringDocumentFormats, NSGraphicsContext, NSLayoutManager, NSTextContainer, NSTextStorage};
    use objc2_core_foundation::{CFURL, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGContext, CGPDFContextClose, CGPDFContextCreateWithURL};
    use objc2_foundation::{NSAttributedString, NSDictionary, NSLocale, NSRange, NSString, NSURL};

    pub fn layout_pdf(rich: &Path, dest: &Path) -> Result<PathBuf, String> {
        autoreleasepool(|_| {
            let url = NSURL::fileURLWithPath(&NSString::from_str(&rich.to_string_lossy()));
            let opts = NSDictionary::new();
            let attr = unsafe {
                NSAttributedString::initWithURL_options_documentAttributes_error(NSAttributedString::alloc(), &url, &opts, None)
            }
            .map_err(|e| format!("can't read the converted text: {}", e.localizedDescription()))?;
            if attr.length() == 0 {
                return Err("the document is empty".into());
            }
            // A4 where the metric system is used, US Letter elsewhere.
            let (pw, ph) = if NSLocale::currentLocale().usesMetricSystem() { (595.0, 842.0) } else { (612.0, 792.0) };
            let margin = 54.0;
            let storage = NSTextStorage::new();
            storage.appendAttributedString(&attr);
            let lm = NSLayoutManager::new();
            storage.addLayoutManager(&lm);
            let mut pages: Vec<(Retained<NSTextContainer>, NSRange)> = Vec::new();
            let total = lm.numberOfGlyphs();
            loop {
                let tc = NSTextContainer::initWithSize(NSTextContainer::alloc(), CGSize::new(pw - 2.0 * margin, ph - 2.0 * margin));
                lm.addTextContainer(&tc);
                let range = lm.glyphRangeForTextContainer(&tc);
                let end = range.location + range.length;
                pages.push((tc, range));
                // Stop at the end, or if a page made no progress (an object
                // too large for any page would loop forever).
                if end >= total || range.length == 0 || pages.len() >= 10_000 {
                    break;
                }
            }

            let out = NSURL::fileURLWithPath(&NSString::from_str(&dest.to_string_lossy()));
            let cf: &CFURL = unsafe { &*(&*out as *const NSURL as *const CFURL) };
            let ctx = unsafe { CGPDFContextCreateWithURL(Some(cf), std::ptr::null(), None) }.ok_or("cannot create PDF context")?;
            let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(pw, ph));
            for (_, range) in &pages {
                if range.length == 0 && pages.len() > 1 {
                    continue;
                }
                unsafe { CGContext::begin_page(Some(&ctx), &rect) };
                CGContext::save_g_state(Some(&ctx));
                // AppKit text draws top-down: flip the page and say so.
                CGContext::translate_ctm(Some(&ctx), 0.0, ph);
                CGContext::scale_ctm(Some(&ctx), 1.0, -1.0);
                let gc = NSGraphicsContext::graphicsContextWithCGContext_flipped(&ctx, true);
                NSGraphicsContext::setCurrentContext(Some(&gc));
                let origin = CGPoint::new(margin, margin);
                lm.drawBackgroundForGlyphRange_atPoint(*range, origin);
                lm.drawGlyphsForGlyphRange_atPoint(*range, origin);
                NSGraphicsContext::setCurrentContext(None);
                CGContext::restore_g_state(Some(&ctx));
                CGContext::end_page(Some(&ctx));
            }
            CGPDFContextClose(Some(&ctx));
            drop(ctx);
            Ok(dest.to_path_buf())
        })
    }
}

/// Export Markdown the frontend already rendered to HTML (`html` is the
/// body) as pdf | docx | rtf | odt | html, next to the Markdown file.
#[command]
pub async fn markdown_export(path: String, html: String, to: String) -> Result<String, String> {
    blocking(move || {
        let p = Path::new(&path);
        let dir = dir_of(p);
        let stem = stem_of(p);
        let dest = unique_dest(dir, &format!("{stem}.{to}"));
        match to.as_str() {
            "html" => {
                std::fs::write(&dest, html_page(&stem, &html, dir, true)).map_err(|e| e.to_string())?;
            }
            "pdf" | "docx" | "rtf" | "odt" => {
                let tmp = temp_path("html");
                std::fs::write(&tmp.0, html_page(&stem, &html, dir, false)).map_err(|e| e.to_string())?;
                if to == "pdf" {
                    rich_to_pdf(&tmp.0, &dest)?;
                } else {
                    textutil(&tmp.0, &to, &dest)?;
                }
            }
            other => return Err(format!("unknown format \"{other}\"")),
        }
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

/// Rendered Markdown (`html`, from the app's Markdown renderer) → PDF at `dest`.
pub(crate) fn markdown_to_pdf(path: &Path, html: &str, dest: &Path) -> Result<PathBuf, String> {
    let tmp = temp_path("html");
    std::fs::write(&tmp.0, html_page(&stem_of(path), html, dir_of(path), false)).map_err(|e| e.to_string())?;
    rich_to_pdf(&tmp.0, dest)
}

/// Word/RTF/ODT/HTML → PDF with formatting kept (no LibreOffice needed).
#[command]
pub async fn rich_text_to_pdf(paths: Vec<String>) -> Result<Vec<String>, String> {
    blocking(move || {
        let mut outs = Vec::new();
        let mut errs = Vec::new();
        for path in &paths {
            let p = Path::new(path);
            let dest = unique_dest(dir_of(p), &format!("{}.pdf", stem_of(p)));
            match rich_to_pdf(p, &dest) {
                Ok(d) => outs.push(d.to_string_lossy().to_string()),
                Err(e) => errs.push(format!("{}: {e}", name_of(p))),
            }
        }
        if outs.is_empty() && !errs.is_empty() {
            return Err(errs.join("; "));
        }
        Ok(outs)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn infer_keeps_ids_and_zip_codes_as_text() {
        assert_eq!(infer("42"), Value::from(42));
        assert_eq!(infer("-3.5"), Value::from(-3.5));
        assert_eq!(infer("007"), Value::String("007".into()));
        assert_eq!(infer("1234567890123456789"), Value::String("1234567890123456789".into()));
        assert_eq!(infer("true"), Value::Bool(true));
        assert_eq!(infer(""), Value::Null);
        assert_eq!(infer(" 5"), Value::String(" 5".into()));
        assert_eq!(infer("1e5x"), Value::String("1e5x".into()));
    }

    #[test]
    fn sniffs_semicolons_and_tabs() {
        assert_eq!(sniff_delimiter("a;b;c\n1;2;3\n"), b';');
        assert_eq!(sniff_delimiter("a\tb\n1\t2\n"), b'\t');
        assert_eq!(sniff_delimiter("name,note\nx,\"a;b\"\n"), b',');
    }

    #[test]
    fn csv_to_json_to_xlsx_round_trip() {
        let d = tmp();
        let csv = d.path().join("people.csv");
        std::fs::write(&csv, "name,age,zip\nAda,36,02139\nGrace,85,\n").unwrap();
        let json = convert_one(&csv, "json").unwrap().remove(0);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&json).unwrap()).unwrap();
        assert_eq!(v[0]["name"], "Ada");
        assert_eq!(v[0]["age"], 36);
        assert_eq!(v[0]["zip"], "02139");
        assert_eq!(v[1]["zip"], Value::Null);
        // Key order follows the CSV columns, not the alphabet.
        let keys: Vec<&String> = v[0].as_object().unwrap().keys().collect();
        assert_eq!(keys, ["name", "age", "zip"]);

        let xlsx = convert_one(&json, "xlsx").unwrap().remove(0);
        let sheets = read_sheets(&xlsx).unwrap();
        assert_eq!(sheets[0].header, ["name", "age", "zip"]);
        assert_eq!(sheets[0].rows[1][1], Value::from(85));
        assert_eq!(sheets[0].rows[0][2], Value::String("02139".into()));

        let back = convert_one(&xlsx, "csv").unwrap().remove(0);
        assert_eq!(std::fs::read_to_string(back).unwrap(), "name,age,zip\nAda,36,02139\nGrace,85,\n");
    }

    #[test]
    fn json_yaml_keep_structure() {
        let d = tmp();
        let j = d.path().join("cfg.json");
        std::fs::write(&j, r#"{"b":1,"a":{"list":[1,2],"on":true}}"#).unwrap();
        let y = convert_one(&j, "yaml").unwrap().remove(0);
        let text = std::fs::read_to_string(&y).unwrap();
        assert!(text.starts_with("b: 1\na:"), "{text}");
        let back = convert_one(&y, "json").unwrap().remove(0);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(back).unwrap()).unwrap();
        assert_eq!(v["a"]["list"][1], 2);
    }

    #[test]
    fn object_of_objects_gets_a_key_column() {
        let v: Value = serde_json::from_str(r#"{"x":{"n":1},"y":{"n":2,"m":3}}"#).unwrap();
        let t = value_to_table(&v, "t");
        assert_eq!(t.header, ["key", "n", "m"]);
        assert_eq!(t.rows[1], vec![Value::from("y"), Value::from(2), Value::from(3)]);
    }

    #[test]
    fn validation_points_at_the_error() {
        let v = validate_text("{\n  \"a\": 1,\n  \"b\": \n}", "json");
        assert!(!v.ok);
        assert_eq!(v.line, Some(4));
        let ok = validate_text("[1,2,3]", "json");
        assert!(ok.ok && ok.message.contains("3 items"));
        let y = validate_text("a: 1\n b: 2\n", "yaml");
        assert!(!y.ok && y.line.is_some());
        let c = validate_text("a,b\n1,2\n1,2,3\n", "csv");
        assert!(!c.ok);
        assert_eq!(c.line, Some(3));
    }

    #[test]
    fn format_sorts_and_minifies() {
        let rt = tauri::async_runtime::block_on;
        let d = tmp();
        let j = d.path().join("x.json");
        std::fs::write(&j, r#"{"b":[1, 2],"a":{"d":1,"c":2}}"#).unwrap();
        let out = rt(data_format(j.to_string_lossy().into(), "sort".into())).unwrap();
        assert!(out.ends_with("x sorted.json"));
        let s = std::fs::read_to_string(&out).unwrap();
        assert!(s.find("\"a\"").unwrap() < s.find("\"b\"").unwrap());
        assert!(s.find("\"c\"").unwrap() < s.find("\"d\"").unwrap());
        let m = rt(data_format(j.to_string_lossy().into(), "minify".into())).unwrap();
        assert_eq!(std::fs::read_to_string(m).unwrap(), "{\"b\":[1,2],\"a\":{\"d\":1,\"c\":2}}\n");
    }

    #[test]
    fn paragraphs_without_blank_lines() {
        // One per line, as word processors and notes apps save text.
        assert_eq!(stats_of("First thought.\nSecond thought!\nThird one?\n").paragraphs, 3);
        // Hard-wrapped prose stays one paragraph per sentence run.
        assert_eq!(stats_of("This sentence is wrapped\nacross two lines.\nAnother one.").paragraphs, 2);
    }

    #[test]
    fn counts_words_and_sentences() {
        let s = stats_of("Hello world. This is a test!\n\nSecond paragraph — e.g. one more?");
        assert_eq!(s.words, 11);
        assert_eq!(s.paragraphs, 2);
        assert_eq!(s.sentences, 4);
        assert_eq!(s.lines, 3);
    }

    #[test]
    fn detects_and_converts_encodings_and_endings() {
        let d = tmp();
        let f = d.path().join("old.txt");
        // "café\r\nnaïve" in Windows-1252.
        std::fs::write(&f, b"caf\xe9\r\nna\xefve\r\n").unwrap();
        let info = tauri::async_runtime::block_on(text_info(f.to_string_lossy().into())).unwrap();
        assert_eq!(info.line_endings, "crlf");
        assert_ne!(info.encoding, "UTF-8");
        let out = tauri::async_runtime::block_on(text_convert(
            vec![f.to_string_lossy().into()],
            Some("utf-8".into()),
            Some("lf".into()),
            None,
            None,
        ))
        .unwrap();
        assert_eq!(std::fs::read_to_string(&out[0]).unwrap(), "café\nnaïve\n");
        assert!(out[0].ends_with("old (UTF-8).txt"));
        // UTF-16 with BOM decodes and isn't mistaken for binary.
        assert_eq!(encode_as("hi", "utf-16le", true).unwrap(), vec![0xFF, 0xFE, b'h', 0, b'i', 0]);
        assert!(!looks_binary(&[0xFF, 0xFE, b'h', 0]));
        assert_eq!(line_endings("a\nb\r\nc"), "mixed");
        assert!(encode_as("日本", "windows-1252", false).is_err());
    }

    #[test]
    fn replace_previews_applies_and_swaps_back() {
        let d = tmp();
        let a = d.path().join("a.md");
        let b = d.path().join("sub").join("b.txt");
        std::fs::create_dir_all(b.parent().unwrap()).unwrap();
        std::fs::write(&a, "Hello World\nhello again\n").unwrap();
        std::fs::write(&b, "say hello\n").unwrap();
        std::fs::create_dir_all(d.path().join("node_modules")).unwrap();
        std::fs::write(d.path().join("node_modules").join("c.md"), "hello").unwrap();
        std::fs::write(d.path().join("bin.dat"), b"hello\0\x01").unwrap();
        let root = vec![d.path().to_string_lossy().to_string()];
        let spec = ReplaceSpec {
            find: "hello".into(),
            replace: "Bye".into(),
            regex: false,
            case_sensitive: false,
            whole_word: true,
            extensions: String::new(),
            include_hidden: false,
        };
        let preview = replace_impl(&root, &spec, false, None).unwrap();
        assert_eq!(preview.total, 3);
        assert_eq!(preview.files.len(), 2);
        assert_eq!(preview.skipped, 1);
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "Hello World\nhello again\n");

        let only = vec![a.to_string_lossy().to_string()];
        let done = replace_impl(&root, &spec, true, Some(&only)).unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "Bye World\nBye again\n");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "say hello\n");
        assert_eq!(done.swap.len(), 1);

        // Regex with capture groups; extension filter.
        let rx = ReplaceSpec { find: r"say (\w+)".into(), replace: "$1 said".into(), regex: true, extensions: "txt".into(), ..spec.clone() };
        let r = replace_impl(&root, &rx, true, None).unwrap();
        assert_eq!(r.files.len(), 1);
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "hello said\n");
        let _ = std::fs::remove_dir_all(Path::new(&done.swap[0].1).parent().unwrap());
        let _ = std::fs::remove_dir_all(Path::new(&r.swap[0].1).parent().unwrap());
    }

    #[test]
    fn markdown_html_becomes_pdf_and_docx() {
        let rt = tauri::async_runtime::block_on;
        let d = tmp();
        let md = d.path().join("notes.md");
        std::fs::write(&md, "# Title").unwrap();
        let body = "<h1>Title</h1><p>Some <strong>bold</strong> text.</p><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>".repeat(40);
        let pdf = rt(markdown_export(md.to_string_lossy().into(), body.clone(), "pdf".into())).unwrap();
        let bytes = std::fs::read(&pdf).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        if let Ok(keep) = std::env::var("FM_KEEP_PDF") {
            let _ = std::fs::copy(&pdf, keep);
        }
        let pages = crate::pdf::page_count_pub(Path::new(&pdf)).unwrap();
        assert!(pages > 1, "40 sections should span several pages, got {pages}");
        let text = crate::docs::doc_to_text(Path::new(&pdf)).unwrap();
        assert!(text.contains("Some bold text"), "{text}");
        let docx = rt(markdown_export(md.to_string_lossy().into(), body, "docx".into())).unwrap();
        assert!(std::fs::read(&docx).unwrap().starts_with(b"PK"));
        let html = rt(markdown_export(md.to_string_lossy().into(), "<p>x</p>".into(), "html".into())).unwrap();
        assert!(std::fs::read_to_string(html).unwrap().contains("<title>notes</title>"));
    }
}

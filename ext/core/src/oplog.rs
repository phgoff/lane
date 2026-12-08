use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const FILE_NAME: &str = "oplog.jsonl";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Actor {
    User,
    Agent,
    System,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Manifest,
    FrameHtml,
    Tokens,
    Comment,
    RacePromote,
    Undo,
}

pub struct NewOp<'a> {
    pub project_revision: &'a str,
    pub actor: Actor,
    pub kind: Kind,
    pub summary: &'a str,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub seq: u64,
    pub id: String,
    pub project_revision: String,
    pub actor: Actor,
    pub kind: Kind,
    pub summary: String,
    pub timestamp: String,
}

fn log_path(project_dir: &Path) -> Result<PathBuf, String> {
    let path = crate::checkpoints::safe_path(project_dir, &Path::new("_system").join(FILE_NAME))?;
    match fs::symlink_metadata(&path) {
        Ok(meta) if !meta.is_file() => Err("Operation log path is not a file".into()),
        Ok(_) => Ok(path),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(path),
        Err(err) => Err(err.to_string()),
    }
}

pub fn append_op(project_dir: &Path, entry: NewOp<'_>) -> Result<Operation, String> {
    let path = log_path(project_dir)?;
    let parent = path.parent().unwrap();
    match fs::create_dir(parent) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err.to_string()),
    }
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|err| err.to_string())?;
    file.lock().map_err(|err| err.to_string())?;
    let end = complete_end(&mut file).map_err(|err| err.to_string())?;
    let last = read_tail(&mut file, end, 1)?.pop();
    let seq = last
        .map_or(0, |op| op.seq)
        .checked_add(1)
        .ok_or("Operation log sequence exhausted")?;
    discard_uncommitted(&file, end).map_err(|err| err.to_string())?;

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let op = Operation {
        seq,
        id: format!("op-{}-{seq}", now.as_millis()),
        project_revision: entry.project_revision.to_owned(),
        actor: entry.actor,
        kind: entry.kind,
        summary: entry.summary.to_owned(),
        timestamp: utc_timestamp(now),
    };
    let mut line = serde_json::to_vec(&op).map_err(|err| err.to_string())?;
    line.push(b'\n');
    file.seek(SeekFrom::Start(end))
        .map_err(|err| err.to_string())?;
    file.write_all(&line)
        .and_then(|()| file.flush())
        .map_err(|err| err.to_string())?;
    Ok(op)
}

pub fn tail_ops(project_dir: &Path, limit: usize) -> Result<Vec<Operation>, String> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let mut file = match File::open(log_path(project_dir)?) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
    };
    file.lock_shared().map_err(|err| err.to_string())?;
    let end = complete_end(&mut file).map_err(|err| err.to_string())?;
    let entries = read_tail(&mut file, end, limit)?;
    if file.metadata().map_err(|err| err.to_string())?.len() != end {
        drop(file);
        let _ = verify_or_truncate_torn_tail(project_dir);
    }
    Ok(entries)
}

pub fn verify_or_truncate_torn_tail(project_dir: &Path) -> Result<(), String> {
    let mut file = match OpenOptions::new()
        .read(true)
        .write(true)
        .open(log_path(project_dir)?)
    {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.to_string()),
    };
    file.lock().map_err(|err| err.to_string())?;
    let end = complete_end(&mut file).map_err(|err| err.to_string())?;
    read_tail(&mut file, end, 1)?;
    discard_uncommitted(&file, end).map_err(|err| err.to_string())
}

fn discard_uncommitted(file: &File, end: u64) -> io::Result<()> {
    if file.metadata()?.len() != end {
        file.set_len(end)?;
        file.sync_all()?;
    }
    Ok(())
}

fn complete_end(file: &mut File) -> io::Result<u64> {
    let len = file.metadata()?.len();
    offset_after_newline(file, len, 1)
}

// Scan backwards so each append reads one record and tail reads only the requested window.
fn offset_after_newline(file: &mut File, mut end: u64, mut count: usize) -> io::Result<u64> {
    let mut buffer = [0; 8192];
    while end > 0 {
        let start = end.saturating_sub(buffer.len() as u64);
        let chunk = &mut buffer[..(end - start) as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(chunk)?;
        for (index, byte) in chunk.iter().enumerate().rev() {
            if *byte == b'\n' {
                count -= 1;
                if count == 0 {
                    return Ok(start + index as u64 + 1);
                }
            }
        }
        end = start;
    }
    Ok(0)
}

fn read_tail(file: &mut File, end: u64, limit: usize) -> Result<Vec<Operation>, String> {
    let start =
        offset_after_newline(file, end.saturating_sub(1), limit).map_err(|err| err.to_string())?;
    file.seek(SeekFrom::Start(start))
        .map_err(|err| err.to_string())?;
    BufReader::new(file.take(end - start))
        .lines()
        .map(|line| {
            let line = line.map_err(|err| err.to_string())?;
            serde_json::from_str(&line)
                .map_err(|err| format!("Invalid operation log record: {err}"))
        })
        .collect()
}

pub(crate) fn utc_timestamp(since_epoch: Duration) -> String {
    let seconds = since_epoch.as_secs();
    let days = seconds / 86_400;
    let mut year = 1970 + 400 * (days / 146_097);
    let mut day = days % 146_097;
    let leap = |year: u64| {
        year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400))
    };
    loop {
        let days_in_year = if leap(year) { 366 } else { 365 };
        if day < days_in_year {
            break;
        }
        day -= days_in_year;
        year += 1;
    }
    let february = if leap(year) { 29 } else { 28 };
    let mut month = 1;
    for days_in_month in [31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] {
        if day < days_in_month {
            break;
        }
        day -= days_in_month;
        month += 1;
    }
    let hour = seconds / 3_600 % 24;
    let minute = seconds / 60 % 60;
    let second = seconds % 60;
    format!(
        "{year:04}-{month:02}-{:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z",
        day + 1,
        since_epoch.subsec_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn append(dir: &Path, summary: &str) -> Operation {
        append_op(
            dir,
            NewOp {
                project_revision: "rev-1",
                actor: Actor::User,
                kind: Kind::Manifest,
                summary,
            },
        )
        .unwrap()
    }

    #[test]
    fn appends_unique_operations_and_reads_bounded_tail_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        assert!(tail_ops(dir, 10).unwrap().is_empty());
        let first = append(dir, "created");
        let second = append(dir, &format!("updated\n{}", "x".repeat(9000)));
        let third = append(dir, "restored");
        assert_eq!([first.seq, second.seq, third.seq], [1, 2, 3]);
        assert_eq!(first.project_revision, "rev-1");
        assert!(first.id.starts_with("op-") && first.id.ends_with("-1"));
        assert!(first.timestamp.ends_with('Z'));
        assert_eq!(tail_ops(dir, 2).unwrap(), [second, third]);
        assert_eq!(tail_ops(dir, usize::MAX).unwrap().len(), 3);
        assert!(tail_ops(dir, 0).unwrap().is_empty());
        assert_eq!(
            fs::read_to_string(log_path(dir).unwrap())
                .unwrap()
                .lines()
                .count(),
            3
        );
    }

    #[test]
    fn concurrent_appends_get_distinct_sequential_ids() {
        let dir = tempfile::tempdir().unwrap();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| append(dir.path(), "updated"));
            }
        });
        let entries = tail_ops(dir.path(), 10).unwrap();
        assert_eq!(
            entries.into_iter().map(|op| op.seq).collect::<Vec<_>>(),
            (1..=8).collect::<Vec<_>>()
        );
    }

    #[test]
    fn recovers_partial_tail_before_reads_and_appends() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let first = append(dir, "created");
        let path = log_path(dir).unwrap();
        let complete = fs::read(&path).unwrap();
        let tear = || {
            OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(b"{\"summary\":\"\xff")
                .unwrap();
        };
        tear();
        assert_eq!(tail_ops(dir, 10).unwrap(), [first]);
        assert_eq!(fs::read(&path).unwrap(), complete);
        tear();
        verify_or_truncate_torn_tail(dir).unwrap();
        assert_eq!(fs::read(&path).unwrap(), complete);
        tear();
        let second = append(dir, "edited");
        assert_eq!(second.seq, 2);
        assert_eq!(tail_ops(dir, 1).unwrap(), [second]);
    }

    #[test]
    fn rejects_malformed_committed_record_without_truncating_it() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        fs::create_dir(dir.join("_system")).unwrap();
        let path = log_path(dir).unwrap();
        let corrupt = b"malformed\npartial";
        fs::write(&path, corrupt).unwrap();
        assert!(tail_ops(dir, 10).is_err());
        assert!(verify_or_truncate_torn_tail(dir).is_err());
        assert_eq!(fs::read(path).unwrap(), corrupt);
    }

    #[test]
    fn formats_utc_dates_at_epoch_and_leap_day() {
        assert_eq!(utc_timestamp(Duration::ZERO), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            utc_timestamp(Duration::from_millis(951_827_696_789)),
            "2000-02-29T12:34:56.789Z"
        );
        assert_eq!(
            utc_timestamp(Duration::from_secs(4_107_542_400)),
            "2100-03-01T00:00:00.000Z"
        );
    }
}

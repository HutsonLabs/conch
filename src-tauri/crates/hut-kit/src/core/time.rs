//! Time as Python's `datetime` and JavaScript's `Date` read and write it: UNIX seconds and
//! milliseconds, `datetime.fromisoformat` ([`iso`]), `Date.parse` ([`parse_iso_ms`]),
//! `toISOString` ([`iso_ms`]) and local wall-clock time.

use std::time::{SystemTime, UNIX_EPOCH};

/// `time.time()`.
pub fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// Milliseconds since the Unix epoch (`Date.now()`).
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// (y, m, d) of a day count since 1970-01-01.
fn civil_date(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

/// (y, m, d, hh, mm, ss) of a UNIX time, UTC.
pub fn civil(t: i64) -> (i64, i64, i64, i64, i64, i64) {
    let (y, m, d) = civil_date(t.div_euclid(86_400));
    let secs = t.rem_euclid(86_400);
    (y, m, d, secs / 3600, secs / 60 % 60, secs % 60)
}

fn month_days(y: i64, m: i64) -> i64 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// `datetime.fromisoformat(s.replace("Z", "+00:00"))` as a UNIX time, and whether it carried an
/// offset. None where Python raises ValueError. A naive time is read as UTC.
pub fn iso(s: &str) -> Option<(f64, bool)> {
    let s = s.replace('Z', "+00:00");
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        t.bytes().all(|c| c.is_ascii_digit()).then(|| t.parse().ok())?
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    if !(1..=12).contains(&mo) || d < 1 || d > month_days(y, mo) {
        return None;
    }
    // Whole microseconds, then one division: what timedelta / timedelta(seconds=1) gives.
    let mut t: i64 = days_from_civil(y, mo, d) * 86_400_000_000;
    let rest = &s[10..];
    if rest.is_empty() {
        return Some((t as f64 / 1e6, false));
    }
    let sep = rest.chars().next()?;
    if sep.is_ascii_digit() || sep.len_utf8() != 1 {
        return None;
    }
    let rest = &rest[1..];
    // time: HH[:MM[:SS[.f+]]] then an optional ±HH:MM[:SS[.f]]
    let (time, tz) = match rest.find(['+', '-']) {
        Some(i) => (&rest[..i], Some(&rest[i..])),
        None => (rest, None),
    };
    let (hms, frac) = match time.split_once(['.', ',']) {
        Some((a, f)) => (a, Some(f)),
        None => (time, None),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    if parts.is_empty() || parts.len() > 3 || parts.iter().any(|p| p.len() != 2 || !p.bytes().all(|c| c.is_ascii_digit())) {
        return None;
    }
    let p: Vec<i64> = parts.iter().map(|x| x.parse().unwrap_or(0)).collect();
    let (h, mi, se) = (p[0], *p.get(1).unwrap_or(&0), *p.get(2).unwrap_or(&0));
    if h > 23 || mi > 59 || se > 59 || (frac.is_some() && parts.len() < 3) {
        return None;
    }
    t += (h * 3600 + mi * 60 + se) * 1_000_000;
    if let Some(f) = frac {
        if f.is_empty() || !f.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let f6 = &f[..f.len().min(6)];
        let us: i64 = format!("{f6:0<6}").parse().ok()?;
        t += us;
    }
    let Some(tz) = tz else {
        return Some((t as f64 / 1e6, false));
    };
    let sign = if tz.starts_with('-') { -1 } else { 1 };
    let tz = &tz[1..];
    let (hh, mm) = match tz.len() {
        4 => (tz.get(0..2)?, tz.get(2..4)?),
        _ => {
            let (a, b) = tz.split_once(':')?;
            (a, b.get(0..2)?)
        }
    };
    let off = (hh.parse::<i64>().ok()? * 3600 + mm.parse::<i64>().ok()? * 60) * 1_000_000;
    Some(((t - sign * off) as f64 / 1e6, true))
}

/// JavaScript's `new Date(ms).toISOString()`: `2026-12-13T07:25:38.123Z`.
pub fn iso_ms(ms: i64) -> String {
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let (y, m, d) = civil_date(days);
    let (h, mi, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// JavaScript's `Date.parse` for the ISO forms kit writes and reads (`YYYY-MM-DD`,
/// `YYYY-MM-DDTHH:MM[:SS[.sss]]` with `Z` or `±HH:MM`, or no zone: local time for date-times,
/// UTC for a bare date). None is NaN.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        t.bytes().all(|c| c.is_ascii_digit()).then(|| t.parse().ok())?
    };
    let y = num(0..4)?;
    if b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return None;
    }
    let (mo, d) = (num(5..7)?, num(8..10)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let day_ms = days_from_civil(y, mo, d) * 86_400_000;
    if b.len() == 10 {
        return Some(day_ms);
    }
    if b.get(10) != Some(&b'T') {
        return None;
    }
    let (h, mi) = (num(11..13)?, num(14..16)?);
    if b.get(13) != Some(&b':') {
        return None;
    }
    let mut i = 16;
    let mut sec = 0;
    let mut milli = 0;
    if b.get(i) == Some(&b':') {
        sec = num(i + 1..i + 3)?;
        i += 3;
        if b.get(i) == Some(&b'.') {
            let start = i + 1;
            let mut j = start;
            while b.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
            if j == start {
                return None;
            }
            let frac = &s[start..j.min(start + 3)];
            milli = format!("{frac:0<3}").parse().ok()?;
            i = j;
        }
    }
    if h > 24 || mi > 59 || sec > 59 {
        return None;
    }
    let t = day_ms + ((h * 60 + mi) * 60 + sec) * 1000 + milli;
    match &s[i..] {
        "Z" => Some(t),
        "" => Some(t - local_offset_ms(t)),
        z if (z.starts_with('+') || z.starts_with('-')) && z.len() == 6 && &z[3..4] == ":" => {
            let sign = if z.starts_with('-') { -1 } else { 1 };
            let off = (z[1..3].parse::<i64>().ok()? * 60 + z[4..6].parse::<i64>().ok()?) * 60_000;
            Some(t - sign * off)
        }
        _ => None,
    }
}

/// The local zone's UTC offset at ms, in ms.
pub fn local_offset_ms(ms: i64) -> i64 {
    let t = (ms / 1000) as libc::time_t;
    // SAFETY: localtime_r fills the zeroed struct it is given.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe {
        libc::localtime_r(&t, &mut tm);
    }
    tm.tm_gmtoff as i64 * 1000
}

/// Local wall-clock `HH:MM:SS` (JavaScript's `toTimeString().slice(0, 8)`).
pub fn local_hms(ms: i64) -> String {
    let local = ms + local_offset_ms(ms);
    let rem = local.rem_euclid(86_400_000) / 1000;
    format!("{:02}:{:02}:{:02}", rem / 3600, rem / 60 % 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_iso() {
        assert_eq!(iso("1970-01-01T00:00:00Z"), Some((0.0, true)));
        assert_eq!(iso("2026-11-24T00:01:30Z").unwrap().0 - iso("2026-11-24T00:00:00Z").unwrap().0, 90.0);
        assert_eq!(iso("2026-11-24T02:00:00+02:00").unwrap().0, iso("2026-11-24T00:00:00Z").unwrap().0);
        assert_eq!(iso("2026-11-24T00:00:00.5Z").unwrap().0 % 1.0, 0.5);
        assert_eq!(iso("2026-11-20"), Some((iso("2026-11-20T00:00:00Z").unwrap().0, false)));
        assert_eq!(iso("2026-13-01"), None);
        assert_eq!(iso("nope"), None);
        assert_eq!(civil(iso("2026-11-20T10:30:05Z").unwrap().0 as i64), (2026, 11, 20, 10, 30, 5));
    }

    #[test]
    fn javascript_iso() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        let t = parse_iso_ms("2026-11-24T10:00:00.000Z").unwrap();
        assert_eq!(iso_ms(t), "2026-11-24T10:00:00.000Z");
        assert_eq!(parse_iso_ms("2020-01-01T00:00:00Z"), Some(1_577_836_800_000));
        assert_eq!(parse_iso_ms("2020-01-01T01:00:00+01:00"), Some(1_577_836_800_000));
        assert_eq!(parse_iso_ms("nope"), None);
        assert_eq!(iso_ms(1_765_610_738_123), "2025-12-13T07:25:38.123Z");
    }
}

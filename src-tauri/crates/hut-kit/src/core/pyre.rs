//! Python `re` patterns (`.devkit.toml`'s `[[value]]` pins) run natively with `fancy_regex`,
//! which has the look-around and backreferences real manifests use. [`compile`] translates what
//! the two read differently:
//!
//! - `$` outside a character class, with no `m` flag in effect: Python matches it at the end
//!   *or before a final newline*; translated to `(?=\n?\z)`.
//! - `\Z` (Python: the very end) → `\z`.
//!
//! `(?P<name>…)`, `(?P=name)`, `\d`/`\w` (Unicode in both) and the inline flags read the same.

use fancy_regex::Regex;

/// The pattern rewritten for fancy_regex (see the module docs).
pub fn translate(p: &str) -> String {
    let multiline = global_flags(p).contains('m');
    let mut out = String::with_capacity(p.len() + 8);
    let mut chars = p.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some('Z') if !in_class => out.push_str("\\z"),
                Some(n) => {
                    out.push('\\');
                    out.push(n);
                }
                None => out.push('\\'),
            },
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                // `[]` and `[^]` start with a literal `]`.
                if chars.peek() == Some(&'^') {
                    out.push(chars.next().unwrap_or('^'));
                }
                if chars.peek() == Some(&']') {
                    out.push_str("\\]");
                    chars.next();
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '$' if !in_class && !multiline => out.push_str("(?=\\n?\\z)"),
            c => out.push(c),
        }
    }
    out
}

/// The flags a leading `(?flags)` group sets for the whole pattern (Python allows them only there).
fn global_flags(p: &str) -> &str {
    p.strip_prefix("(?")
        .and_then(|r| r.split_once(')'))
        .map(|(f, _)| f)
        .filter(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_alphabetic()))
        .unwrap_or("")
}

/// A Python pattern, compiled; Err carries a one-line reason.
pub fn compile(p: &str) -> Result<Regex, String> {
    Regex::new(&translate(p)).map_err(|e| format!("pattern {p:?}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dollar_as_python_reads_it() {
        assert_eq!(translate("a$"), "a(?=\\n?\\z)");
        assert_eq!(translate("(?m)^a$"), "(?m)^a$");
        assert_eq!(translate("\\$HOME"), "\\$HOME");
        assert_eq!(translate("[$]x"), "[$]x");
        assert_eq!(translate("[]$]"), "[\\]$]");
        assert_eq!(translate("x\\Z"), "x\\z");
        let re = compile("v = (\\d+)$").unwrap();
        assert_eq!(re.captures("v = 12\n").unwrap().unwrap().get(1).unwrap().as_str(), "12");
        assert!(!re.is_match("v = 12\n\n").unwrap());
        assert!(compile("(?m)^v=(\\d+)$").unwrap().is_match("v=1\nw\n").unwrap());
    }

    #[test]
    fn lookaround_and_backrefs() {
        let re = compile(r#"(?m)^name = "(?!convert-guest")[^"]+"\nversion = "([^"]+)"\n(?!source = )"#).unwrap();
        let lock = "name = \"a\"\nversion = \"1.0\"\nsource = \"x\"\nname = \"b\"\nversion = \"2.0\"\n\n";
        let c = re.captures(lock).unwrap().unwrap();
        assert_eq!(c.get(1).unwrap().as_str(), "2.0");
        assert!(compile(r"(?P<q>['\x22])x(?P=q)").unwrap().is_match("'x'").unwrap());
        assert!(compile("(").is_err());
    }
}

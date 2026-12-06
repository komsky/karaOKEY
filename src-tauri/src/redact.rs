//! Secret redaction for logs and diagnostics reports (mirrors `redact()` in analyzer/src/karaokey_analyzer/util.py).
//!
//! Removes: registered secrets verbatim (e.g. the Suno token from settings), JWTs (`eyJ...`), `Bearer <x>`,
//! `__session=` / `__client=` / `__refresh=` cookies, `token=` / `sig=` / `X-Amz-Signature=` / `password=`-style
//! query values, `Cookie:` / `Authorization:` header values and `"sunoToken": "..."`-style JSON values.
//! `redact_json` also blanks every value whose key looks secret (token, cookie, secret, password, session ...).
//! Test cases are shared with the Python tests (analyzer/tests/redaction_cases.json).

use serde_json::Value;

pub const MARK: &str = "[redacted]";

/// Keys whose values are secrets in structured data. Case-insensitive substring match.
pub fn is_secret_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    [
        "token", "cookie", "secret", "passw", "authoriz", "session", "signature", "credential", "apikey", "api_key", "api-key",
        "privatekey", "private_key",
    ]
    .iter()
    .any(|s| k.contains(s))
}

fn is_b64url(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_'
}

fn is_key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_'
}

/// Query/cookie style keys (`key=value`) whose value is secret.
fn is_secret_param(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    if k.starts_with("__session") || k.starts_with("__client") || k.starts_with("__refresh") {
        return true;
    }
    [
        "token", "sig", "signature", "credential", "security-token", "password", "passwd", "apikey", "api_key", "api-key",
        "client_secret", "client-secret", "session_id", "sessionid", "session-id",
    ]
    .iter()
    .any(|s| k.ends_with(s))
}

/// Redact `text`. `secrets` are removed verbatim first (ignored when shorter than 8 chars).
pub fn redact(text: &str, secrets: &[String]) -> String {
    let mut s = text.to_string();
    let mut secs: Vec<&str> = secrets.iter().map(|x| x.trim()).filter(|x| x.len() >= 8).collect();
    secs.sort_by_key(|x| std::cmp::Reverse(x.len()));
    for sec in secs {
        if s.contains(sec) {
            s = s.replace(sec, MARK);
        }
    }
    let s = jwts(&s);
    let s = bearer(&s);
    let s = params(&s);
    let s = headers(&s);
    quoted_pairs(&s)
}

/// `eyJ<4+>.<4+>.<0+>` (base64url) -> `[redacted-token]`
fn jwts(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i..].starts_with(&['e', 'y', 'J']) && (i == 0 || !is_b64url(chars[i - 1])) {
            let seg = |from: usize| -> usize {
                let mut j = from;
                while j < chars.len() && is_b64url(chars[j]) {
                    j += 1;
                }
                j
            };
            let a = seg(i + 3);
            if a - i >= 7 && a < chars.len() && chars[a] == '.' {
                let b = seg(a + 1);
                if b - a > 4 && b < chars.len() && chars[b] == '.' {
                    let c = seg(b + 1);
                    out.push_str("[redacted-token]");
                    i = c;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// `Bearer <token>` -> `Bearer [redacted]`
fn bearer(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while let Some(pos) = lower[i..].find("bearer") {
        let start = i + pos;
        let after = start + 6;
        let ws = s[after..].chars().take_while(|c| c.is_whitespace()).map(|c| c.len_utf8()).sum::<usize>();
        let prev_ok = start == 0 || !s[..start].chars().last().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false);
        if ws == 0 || !prev_ok {
            out.push_str(&s[i..after]);
            i = after;
            continue;
        }
        let vstart = after + ws;
        let vlen = s[vstart..]
            .chars()
            .take_while(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | ',' | ';' | '}' | ']'))
            .map(|c| c.len_utf8())
            .sum::<usize>();
        out.push_str(&s[i..vstart]);
        if vlen > 0 && !s[vstart..].starts_with("[redacted") {
            out.push_str(MARK);
        } else {
            out.push_str(&s[vstart..vstart + vlen]);
        }
        i = vstart + vlen;
    }
    out.push_str(&s[i..]);
    out
}

/// `key=value` where key is secret (query strings, cookies, form bodies).
fn params(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'=' {
            // key = maximal run of key chars before '='
            let mut k = i;
            while k > 0 && is_key_char(bytes[k - 1] as char) {
                k -= 1;
            }
            if k < i && is_secret_param(&s[k..i]) {
                let vstart = i + 1;
                let mut v = vstart;
                while v < bytes.len() && !matches!(bytes[v], b'&' | b';' | b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\'' | b',') {
                    v += 1;
                }
                if v > vstart && !s[vstart..].starts_with("[redacted") {
                    out.push_str(&s[last..vstart]);
                    out.push_str(MARK);
                    last = v;
                }
                i = v.max(i + 1);
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[last..]);
    out
}

/// `Cookie: ...`, `Set-Cookie: ...`, `Authorization: ...` (also quoted keys and `=`): value -> `[redacted]`.
fn headers(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    let mut i = 0;
    while i < s.len() {
        let hit = ["set-cookie", "cookie", "authorization"].iter().find(|k| lower[i..].starts_with(*k)).copied();
        let Some(key) = hit else {
            i += s[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            continue;
        };
        let prev = s[..i].chars().last();
        if prev.map(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-').unwrap_or(false) {
            i += key.len();
            continue;
        }
        let quoted_key = matches!(prev, Some('"') | Some('\''));
        let mut j = i + key.len();
        let b = s.as_bytes();
        if quoted_key && j < b.len() && matches!(b[j], b'"' | b'\'') {
            j += 1;
        }
        while j < b.len() && b[j] == b' ' {
            j += 1;
        }
        if j >= b.len() || !matches!(b[j], b':' | b'=') {
            i += key.len();
            continue;
        }
        j += 1;
        while j < b.len() && b[j] == b' ' {
            j += 1;
        }
        let quote = if j < b.len() && matches!(b[j], b'"' | b'\'') {
            j += 1;
            Some(b[j - 1])
        } else {
            None
        };
        let mut v = j;
        while v < b.len() {
            let c = b[v];
            let stop = match quote {
                Some(q) => c == q || c == b'\n',
                None if quoted_key => matches!(c, b'"' | b'\'' | b',' | b'}' | b'\r' | b'\n'),
                None => matches!(c, b'\r' | b'\n'),
            };
            if stop {
                break;
            }
            v += 1;
        }
        if v > j && !s[j..].starts_with("[redacted") {
            out.push_str(&s[last..j]);
            out.push_str(MARK);
            last = v;
        }
        i = v.max(i + key.len());
    }
    out.push_str(&s[last..]);
    out
}

/// `"someToken": "value"` / `'cookie': 'value'` -> value redacted.
fn quoted_pairs(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    let mut i = 0;
    while i < b.len() {
        let q = b[i];
        if q != b'"' && q != b'\'' {
            i += 1;
            continue;
        }
        let ks = i + 1;
        let mut ke = ks;
        while ke < b.len() && is_key_char(b[ke] as char) {
            ke += 1;
        }
        if ke >= b.len() || b[ke] != q || ke == ks || !is_secret_key(&s[ks..ke]) {
            i += 1;
            continue;
        }
        let mut j = ke + 1;
        while j < b.len() && b[j] == b' ' {
            j += 1;
        }
        if j >= b.len() || b[j] != b':' {
            i = ke + 1;
            continue;
        }
        j += 1;
        while j < b.len() && b[j] == b' ' {
            j += 1;
        }
        if j >= b.len() || !matches!(b[j], b'"' | b'\'') {
            i = j;
            continue;
        }
        let vq = b[j];
        let vs = j + 1;
        let mut ve = vs;
        while ve < b.len() && b[ve] != vq {
            if b[ve] == b'\\' {
                ve += 1;
            }
            ve += 1;
        }
        let ve = ve.min(b.len());
        if ve > vs && !s[vs..].starts_with("[redacted") {
            out.push_str(&s[last..vs]);
            out.push_str(MARK);
            last = ve;
        }
        i = ve + 1;
    }
    out.push_str(&s[last.min(s.len())..]);
    out
}

/// Deep copy with secret-named keys blanked (non-empty values only) and every string redacted.
pub fn redact_json(v: &Value, secrets: &[String]) -> Value {
    match v {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, val)| {
                    let empty = matches!(val, Value::Null | Value::Bool(false)) || val.as_str().map(str::is_empty).unwrap_or(false);
                    if is_secret_key(k) && !empty {
                        (k.clone(), Value::String(MARK.into()))
                    } else {
                        (k.clone(), redact_json(val, secrets))
                    }
                })
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.iter().map(|x| redact_json(x, secrets)).collect()),
        Value::String(s) => Value::String(redact(s, secrets)),
        other => other.clone(),
    }
}

/// String values stored under secret-looking keys anywhere in `v` (e.g. settings.sunoToken), for verbatim removal.
pub fn collect_secrets(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(map) => {
            for (k, val) in map {
                if let (true, Some(s)) = (is_secret_key(k), val.as_str()) {
                    let s = s.trim();
                    if s.len() >= 8 {
                        out.push(s.to_string());
                        // `__client=<value>` style settings: also the bare value
                        if let Some((_, rest)) = s.split_once('=') {
                            if rest.len() >= 8 {
                                out.push(rest.to_string());
                            }
                        }
                    }
                }
                collect_secrets(val, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|x| collect_secrets(x, out)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CASES: &str = include_str!("../../analyzer/tests/redaction_cases.json");

    #[test]
    fn shared_cases_with_python() {
        let v: Value = serde_json::from_str(CASES).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert!(cases.len() >= 10);
        for c in cases {
            let input = c["input"].as_str().unwrap();
            let out = redact(input, &[]);
            for a in c["absent"].as_array().unwrap() {
                assert!(!out.contains(a.as_str().unwrap()), "{input:?} -> {out:?} still has {a}");
            }
            for p in c.get("present").and_then(|p| p.as_array()).into_iter().flatten() {
                assert!(out.contains(p.as_str().unwrap()), "{input:?} -> {out:?} lost {p}");
            }
            if c.get("exact").and_then(|e| e.as_bool()) == Some(true) {
                assert_eq!(out, input);
            }
        }
    }

    #[test]
    fn registered_secrets_and_json() {
        let jwt = serde_json::from_str::<Value>(CASES).unwrap()["jwt"].as_str().unwrap().to_string();
        let settings = json!({
            "sunoToken": "__client=opaque-long-client-cookie",
            "libraryDir": "D:/Karaoke",
            "nested": {"apiKey": "k-1234567890", "keyShift": 3, "emptyToken": ""},
            "playerName": "Ania"
        });
        let mut secrets = vec![];
        collect_secrets(&settings, &mut secrets);
        assert!(secrets.contains(&"opaque-long-client-cookie".to_string()));
        let red = redact_json(&settings, &secrets);
        let text = red.to_string();
        assert!(!text.contains("opaque-long-client-cookie") && !text.contains("k-1234567890"));
        assert_eq!(red["libraryDir"], "D:/Karaoke");
        assert_eq!(red["nested"]["keyShift"], 3);
        assert_eq!(red["nested"]["emptyToken"], "");
        assert_eq!(red["playerName"], "Ania");
        // a secret echoed anywhere in free text
        let log = format!("ERROR suno said 401 for opaque-long-client-cookie / {jwt} / params {}", json!({"sunoToken": "abcdefgh123"}));
        let out = redact(&log, &secrets);
        assert!(!out.contains("opaque-long-client-cookie") && !out.contains(&jwt) && !out.contains("abcdefgh123"), "{out}");
        assert!(out.contains("ERROR suno said 401"));
    }

    #[test]
    fn no_false_positives_and_unicode() {
        for s in [
            "Zażółć gęślą jaźń - Ballada.txt",
            "keyShift=2 tokenizer ready, sessions: 3",
            "C:\\Users\\Ania\\AppData\\Local\\KaraOKEY\\logs\\analyzer.log",
            "eyJ short. not.a jwt",
        ] {
            assert_eq!(redact(s, &[]), s);
        }
        assert_eq!(redact("a=1&token=xyz&b=2", &[]), "a=1&token=[redacted]&b=2");
        assert_eq!(redact("Authorization: Bearer abc.def", &[]), "Authorization: [redacted]");
        // idempotent
        let once = redact("Cookie: __session=abc; x", &[]);
        assert_eq!(redact(&once, &[]), once);
    }
}

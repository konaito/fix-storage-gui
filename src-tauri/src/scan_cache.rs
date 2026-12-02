//! The last scan's result, kept in the app data folder so the list can be shown right after
//! launch, before a new scan (#100).
//!
//! * `scan-cache.json` (`scan-cache-dev.json` in a debug build) – metadata only: the same fields a scan returns (path, name, size, dates,
//!   category, hard block, hard-link flag) plus the AI's verdict and reason per item. No file
//!   contents, no tokens. Written atomically with 0600 permissions, like `accounts.json`.
//! * Only typed fields are stored: anything else the window sends is dropped by serde.
//! * Loading never trusts the stored hard block: every path is checked again with today's rules,
//!   and items that are gone are marked (`missing`) so they can't be selected. Moving to the Trash
//!   checks both again anyway (`trash.rs`).

use crate::roots::mac_roots;
use crate::safety::Guard;
use crate::scan::{DiskSpace, ScanItem};
use crate::siwc::store::write_private;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::Mutex;

/// A debug build (`tauri dev`) keeps its own file, like `siwc::DATA_DIR`, so it never shows or
/// replaces the release app's last scan (#102).
pub const FILE: &str = if cfg!(debug_assertions) {
    "scan-cache-dev.json"
} else {
    "scan-cache.json"
};
/// Bump when the stored shape changes; other versions read as "no cache".
pub const VERSION: u32 = 1;
/// A scan returns at most 400 items; this only keeps a bad caller from writing a huge file.
const MAX_ITEMS: usize = 5000;
const MAX_REASON_CHARS: usize = 2000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    Mac,
    Folder { path: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Safe,
    Caution,
    Keep,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiVerdict {
    pub verdict: Verdict,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedItem {
    #[serde(flatten)]
    pub item: ScanItem,
    #[serde(default)]
    pub ai: Option<AiVerdict>,
    /// Set on load: nothing is at `path` any more. Not a hard block; the window shows it as "見つからない".
    #[serde(default)]
    pub missing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanCache {
    pub version: u32,
    /// When the scan finished, ms since epoch. AI runs and Trash moves later don't change it.
    pub scanned_at_ms: f64,
    pub target: Target,
    pub min_size: u64,
    pub items: Vec<CachedItem>,
    pub denied: Vec<String>,
    pub disk: Option<DiskSpace>,
    /// The list showed the original rules' verdict for items the AI had not judged (#26).
    #[serde(default)]
    pub rule_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loaded {
    pub cache: ScanCache,
    /// How many items are gone since the cached scan (`missing` on each).
    pub missing: usize,
}

/// One save at a time: `write_private` names its temporary file after the process id only.
static SAVE_LOCK: Mutex<()> = Mutex::new(());

pub fn save(dir: &Path, cache: &ScanCache) -> Result<(), String> {
    if cache.version != VERSION {
        return Err(format!("スキャン結果の形式が違います（{}）", cache.version));
    }
    if cache.items.len() > MAX_ITEMS {
        return Err("スキャン結果が大きすぎるため保存しません".into());
    }
    let mut cache = cache.clone();
    for i in &mut cache.items {
        // Recomputed on every load.
        i.missing = false;
        if let Some(ai) = &mut i.ai {
            if ai.reason.chars().count() > MAX_REASON_CHARS {
                ai.reason = ai.reason.chars().take(MAX_REASON_CHARS).collect();
            }
        }
    }
    let body = serde_json::to_vec(&cache).map_err(|e| e.to_string())?;
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    write_private(&dir.join(FILE), &body)
        .map_err(|e| format!("前回のスキャン結果を保存できません: {e}"))
}

/// Reads the cache. A missing, broken or older-format file is "no cache" (it is only a cache; the
/// next save replaces it). Hard blocks are recomputed with `home`'s rules and gone items marked.
pub fn load(dir: &Path, home: &str) -> Option<Loaded> {
    let text = match fs::read_to_string(dir.join(FILE)) {
        Ok(t) => t,
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!("scan cache: not read: {e}");
            }
            return None;
        }
    };
    let mut cache: ScanCache = match serde_json::from_str(&text) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("scan cache: ignored a file that can't be read: {e}");
            return None;
        }
    };
    if cache.version != VERSION {
        return None;
    }
    let roots = mac_roots(home);
    let guard = Guard::new(home, &roots, true);
    let mut missing = 0;
    for c in &mut cache.items {
        c.item.blocked = guard.check(&c.item.path);
        c.missing = fs::symlink_metadata(&c.item.path).is_err();
        if c.missing {
            missing += 1;
        }
    }
    Some(Loaded { cache, missing })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::roots::CategoryId;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("fsg-cache-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn item(path: &str, blocked: Option<&str>) -> ScanItem {
        ScanItem {
            path: path.into(),
            name: path.rsplit('/').next().unwrap().into(),
            size: 123_456_789,
            dir: false,
            category: CategoryId::Documents,
            modified_ms: Some(1_700_000_000_000.0),
            last_used_ms: None,
            blocked: blocked.map(str::to_string),
            shared: false,
        }
    }

    fn cache(items: Vec<CachedItem>) -> ScanCache {
        ScanCache {
            version: VERSION,
            scanned_at_ms: 1_764_700_000_000.0,
            target: Target::Mac,
            min_size: 100_000_000,
            items,
            denied: vec!["/x/denied".into()],
            disk: Some(DiskSpace {
                total: 1000,
                available: 10,
            }),
            rule_only: false,
        }
    }

    #[test]
    fn round_trip_keeps_ai_verdicts_and_is_private() {
        let home = tmp("rt");
        let h = home.to_string_lossy().to_string();
        let f = home.join("Downloads/big.dmg");
        fs::create_dir_all(f.parent().unwrap()).unwrap();
        fs::write(&f, b"x").unwrap();
        let data = home.join("data");
        let c = cache(vec![CachedItem {
            item: item(&f.to_string_lossy(), None),
            ai: Some(AiVerdict {
                verdict: Verdict::Safe,
                reason: "インストーラー".into(),
            }),
            missing: true,
        }]);
        save(&data, &c).unwrap();
        let mode = fs::metadata(data.join(FILE)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let l = load(&data, &h).expect("cache");
        // A stale `missing` from the window is never stored; load sets it from the disk.
        assert_eq!(l.missing, 0);
        assert!(!l.cache.items[0].missing);
        assert_eq!(l.cache.scanned_at_ms, c.scanned_at_ms);
        assert_eq!(l.cache.target, Target::Mac);
        assert_eq!(l.cache.denied, c.denied);
        let got = &l.cache.items[0];
        assert_eq!(got.item.path, c.items[0].item.path);
        assert_eq!(got.item.size, 123_456_789);
        assert!(got.item.blocked.is_none(), "{:?}", got.item.blocked);
        let ai = got.ai.as_ref().unwrap();
        assert_eq!(ai.verdict, Verdict::Safe);
        assert_eq!(ai.reason, "インストーラー");
        let _ = fs::remove_dir_all(&home);
    }

    /// A stale or edited cache can't unlock a protected path, and gone items can't be selected.
    #[test]
    fn load_rechecks_hard_blocks_and_marks_gone_items() {
        let home = tmp("guard");
        let h = home.to_string_lossy().to_string();
        let key = home.join(".ssh/id_rsa");
        fs::create_dir_all(key.parent().unwrap()).unwrap();
        fs::write(&key, b"k").unwrap();
        let gone = home.join("Downloads/gone.zip");
        let data = home.join("data");
        save(
            &data,
            &cache(vec![
                CachedItem {
                    item: item(&key.to_string_lossy(), None),
                    ai: Some(AiVerdict {
                        verdict: Verdict::Safe,
                        reason: "edited".into(),
                    }),
                    missing: false,
                },
                CachedItem {
                    item: item(&gone.to_string_lossy(), None),
                    ai: None,
                    missing: false,
                },
            ]),
        )
        .unwrap();
        let l = load(&data, &h).unwrap();
        assert!(
            l.cache.items[0].item.blocked.is_some(),
            "~/.ssh must stay blocked"
        );
        assert!(!l.cache.items[0].missing);
        assert_eq!(l.missing, 1);
        // Gone is not protected: no hard block reason, only the mark.
        assert!(l.cache.items[1].missing);
        assert!(l.cache.items[1].item.blocked.is_none());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn missing_broken_or_other_version_is_no_cache() {
        let home = tmp("bad");
        let h = home.to_string_lossy().to_string();
        assert!(load(&home, &h).is_none(), "no file");
        fs::write(home.join(FILE), b"{ not json").unwrap();
        assert!(load(&home, &h).is_none(), "broken file");
        let mut v = serde_json::to_value(cache(vec![])).unwrap();
        v["version"] = serde_json::json!(VERSION + 1);
        fs::write(home.join(FILE), serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(load(&home, &h).is_none(), "other version");
        let mut bad = cache(vec![]);
        bad.version = VERSION + 1;
        assert!(save(&home, &bad).is_err());
        let _ = fs::remove_dir_all(&home);
    }

    /// Only typed metadata is written: extra fields from the window are dropped.
    #[test]
    fn unknown_fields_are_not_stored() {
        let home = tmp("extra");
        let mut v = serde_json::to_value(cache(vec![CachedItem {
            item: item("/x/a", None),
            ai: None,
            missing: false,
        }]))
        .unwrap();
        v["secret"] = serde_json::json!("token");
        v["items"][0]["contents"] = serde_json::json!("file body");
        let parsed: ScanCache = serde_json::from_value(v).unwrap();
        save(&home, &parsed).unwrap();
        let text = fs::read_to_string(home.join(FILE)).unwrap();
        assert!(
            !text.contains("token") && !text.contains("file body"),
            "{text}"
        );
        let _ = fs::remove_dir_all(&home);
    }

    /// The window's JSON (camelCase, `kind`-tagged target) parses.
    #[test]
    fn parses_the_window_shape() {
        let c: ScanCache = serde_json::from_str(
            r#"{"version":1,"scannedAtMs":1.5,"target":{"kind":"folder","path":"/Users/u/Downloads"},"minSize":10000000,
            "items":[{"path":"/Users/u/Downloads/a.dmg","name":"a.dmg","size":5,"dir":false,"category":"documents",
            "modifiedMs":null,"lastUsedMs":2.0,"blocked":null,"shared":true,"ai":{"verdict":"caution","reason":"r"}}],
            "denied":[],"disk":null,"ruleOnly":true}"#,
        )
        .unwrap();
        assert_eq!(
            c.target,
            Target::Folder {
                path: "/Users/u/Downloads".into()
            }
        );
        assert!(c.rule_only);
        assert!(c.items[0].item.shared);
        assert_eq!(c.items[0].ai.as_ref().unwrap().verdict, Verdict::Caution);
    }
}

//! Local persistence for Sign in with ChatGPT.
//!
//! * `host.json`      – this host's stable `ext_agent_host_id` (opaque, not a secret).
//! * `accounts.json`  – non-secret account metadata (issued client_id, verified subject, email, flags).
//! * Tokens           – macOS Keychain in release builds (one generic-password item per issued
//!   client_id, see keychain.rs). Debug builds keep them in `credentials/<client_id>.json` (0600)
//!   instead and never call the keychain (#102).

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(all(target_os = "macos", not(debug_assertions)))]
use super::keychain as secrets;
#[cfg(debug_assertions)]
use file_secrets as secrets;
#[cfg(all(not(target_os = "macos"), not(debug_assertions)))]
use unsupported as secrets;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostFile {
    pub ext_agent_host_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountMeta {
    /// Issued client id (`oaiapp_...`). Never `dynamic_agent_client`.
    pub client_id: String,
    /// Validated ID-token `sub`.
    pub subject: String,
    pub email: Option<String>,
    pub scopes: Vec<String>,
    pub plan_enabled: bool,
    /// The refresh token stopped working or the app was disconnected; sign in again.
    #[serde(default)]
    pub needs_reauth: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountsFile {
    pub active: Option<String>,
    pub accounts: Vec<AccountMeta>,
    /// "You're using your ChatGPT plan" is shown only once, after the first sign-in with plan usage.
    #[serde(default)]
    pub welcome_shown: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub id_token: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub token_type: String,
    /// Unix seconds.
    pub expires_at: i64,
    pub scopes: Vec<String>,
    /// Unix seconds when the token response was received.
    pub saved_at: i64,
}

/// Writes atomically with 0600 permissions.
pub fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    /// Returns this host's ID, creating and persisting a UUIDv4 URN on first use.
    pub fn host_id(&self) -> Result<String, String> {
        let path = self.dir.join("host.json");
        if let Ok(text) = fs::read_to_string(&path) {
            if let Ok(h) = serde_json::from_str::<HostFile>(&text) {
                if h.ext_agent_host_id.starts_with("urn:uuid:") {
                    return Ok(h.ext_agent_host_id);
                }
            }
        }
        let id = format!("urn:uuid:{}", uuid::Uuid::new_v4().hyphenated());
        let body = serde_json::to_vec_pretty(&HostFile {
            ext_agent_host_id: id.clone(),
        })
        .map_err(|e| e.to_string())?;
        write_private(&path, &body).map_err(|e| format!("host ID を保存できません: {e}"))?;
        Ok(id)
    }

    /// Reads `accounts.json`. A missing file means no accounts yet. A file that can't be parsed is
    /// moved aside (`accounts.json.broken-<unix seconds>`) and reported as an error, so it is never
    /// silently replaced by an empty list on the next save. Other read errors are returned as is.
    pub fn accounts(&self) -> Result<AccountsFile, String> {
        let path = self.dir.join("accounts.json");
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(AccountsFile::default())
            }
            Err(e) => return Err(format!("アカウント情報（accounts.json）を読めません: {e}")),
        };
        match parse_accounts(&text) {
            Ok(a) => Ok(a),
            Err(why) => {
                let secs = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let aside = self.dir.join(format!("accounts.json.broken-{secs}"));
                match fs::rename(&path, &aside) {
                    Ok(()) => Err(format!(
                        "アカウント情報（accounts.json）が壊れていたため {} に退避しました（{why}）。保存済みのアカウントは読み込めないので、もう一度サインインしてください",
                        aside.display()
                    )),
                    Err(e) => Err(format!("アカウント情報（accounts.json）が壊れていて、退避もできませんでした（{why} / {e}）")),
                }
            }
        }
    }

    pub fn save_accounts(&self, a: &AccountsFile) -> Result<(), String> {
        let body = serde_json::to_vec_pretty(a).map_err(|e| e.to_string())?;
        write_private(&self.dir.join("accounts.json"), &body).map_err(|e| e.to_string())
    }

    pub fn load_credentials(&self, client_id: &str) -> Option<Credentials> {
        let text = secrets::get(&self.dir, client_id)?;
        serde_json::from_str(&text).ok()
    }

    pub fn save_credentials(&self, client_id: &str, c: &Credentials) -> Result<(), String> {
        let text = serde_json::to_string(c).map_err(|e| e.to_string())?;
        secrets::set(&self.dir, client_id, &text)
    }

    pub fn clear_credentials(&self, client_id: &str) -> Result<(), String> {
        secrets::delete(&self.dir, client_id)
    }

    /// Client ids that have stored tokens (keychain items in release builds, files in debug
    /// builds). Reads names only, never the secrets.
    pub fn stored_client_ids(&self) -> Result<Vec<String>, String> {
        secrets::client_ids(&self.dir)
    }
}

pub(crate) fn parse_accounts(text: &str) -> Result<AccountsFile, String> {
    serde_json::from_str(text).map_err(|e| e.to_string())
}

/// Debug builds: one 0600 JSON file per client id under `<dir>/credentials/`. The ad-hoc signed
/// debug binary changes its signature on every build, so keychain reads would prompt for the
/// login password each time (#102).
#[cfg(debug_assertions)]
mod file_secrets {
    use std::fs;
    use std::path::{Path, PathBuf};

    fn path(dir: &Path, client_id: &str) -> Result<PathBuf, String> {
        let ok = !client_id.is_empty()
            && client_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if !ok {
            return Err(format!("client_id に使えない文字があります: {client_id:?}"));
        }
        Ok(dir.join("credentials").join(format!("{client_id}.json")))
    }

    pub fn client_ids(dir: &Path) -> Result<Vec<String>, String> {
        let entries = match fs::read_dir(dir.join("credentials")) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(format!("保存したトークンの一覧を読めません: {e}")),
        };
        let mut ids: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let id = name.strip_suffix(".json")?.to_string();
                path(dir, &id).ok().map(|_| id)
            })
            .collect();
        ids.sort();
        Ok(ids)
    }

    pub fn get(dir: &Path, client_id: &str) -> Option<String> {
        fs::read_to_string(path(dir, client_id).ok()?).ok()
    }

    pub fn set(dir: &Path, client_id: &str, value: &str) -> Result<(), String> {
        super::write_private(&path(dir, client_id)?, value.as_bytes())
            .map_err(|e| format!("トークンを保存できません: {e}"))
    }

    pub fn delete(dir: &Path, client_id: &str) -> Result<(), String> {
        match fs::remove_file(path(dir, client_id)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("トークンを削除できません: {e}")),
        }
    }
}

// fix-storage-gui is macOS-only. These stubs only keep `cargo check --release` working on other
// systems.
#[cfg(all(not(target_os = "macos"), not(debug_assertions)))]
mod unsupported {
    use std::path::Path;

    pub fn client_ids(_dir: &Path) -> Result<Vec<String>, String> {
        Ok(vec![])
    }
    pub fn get(_dir: &Path, _client_id: &str) -> Option<String> {
        None
    }
    pub fn set(_dir: &Path, _client_id: &str, _value: &str) -> Result<(), String> {
        Err("このアプリは macOS 専用です（キーチェーンが必要です）".into())
    }
    pub fn delete(_dir: &Path, _client_id: &str) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every `.rs` file under `src/`, as (path relative to `src/`, text). Read at run time so the
    /// keychain service name never ends up in the test binary.
    fn sources() -> Vec<(String, String)> {
        fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, String)>) {
            for e in fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, root, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    let rel = p.strip_prefix(root).unwrap().to_string_lossy().into_owned();
                    out.push((rel, fs::read_to_string(&p).unwrap()));
                }
            }
        }
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut out = Vec::new();
        walk(&root, &root, &mut out);
        assert!(out.len() > 5, "no sources found under {}", root.display());
        out
    }

    /// #102: the ad-hoc signed debug build must never touch the keychain (macOS asks for the login
    /// password every time a rebuilt binary reads an item). All keychain calls live in
    /// `siwc/keychain.rs`, and `siwc/mod.rs` compiles that module only into release builds.
    #[test]
    fn keychain_code_is_release_only() {
        // Split so this test doesn't match itself.
        let needles = [
            ["keyring", "::"].concat(),
            ["security", "_framework"].concat(),
        ];
        let keychain_file = Path::new("siwc").join("keychain.rs");
        let keychain_file = keychain_file.to_string_lossy();
        let mut outside = Vec::new();
        for (path, text) in sources() {
            if path == keychain_file {
                continue;
            }
            for (i, line) in text.lines().enumerate() {
                if needles.iter().any(|n| line.contains(n.as_str())) {
                    outside.push(format!("{path}:{}: {}", i + 1, line.trim()));
                }
            }
        }
        assert!(
            outside.is_empty(),
            "keychain APIs used outside siwc/keychain.rs:\n{}",
            outside.join("\n")
        );
        let (_, siwc_rs) = sources()
            .into_iter()
            .find(|(p, _)| Path::new(p) == Path::new("siwc").join("mod.rs"))
            .unwrap();
        let lines: Vec<&str> = siwc_rs.lines().map(str::trim).collect();
        let decl = lines
            .iter()
            .position(|l| *l == "mod keychain;")
            .expect("siwc/mod.rs must declare `mod keychain;`");
        assert_eq!(
            lines[decl - 1],
            "#[cfg(all(target_os = \"macos\", not(debug_assertions)))]",
            "`mod keychain;` must be compiled only into macOS release builds"
        );
    }

    /// #102: debug builds keep tokens in 0600 files under `<dir>/credentials/`, and the orphan
    /// cleanup lists those files. Never runs in release builds (it would use the keychain).
    #[cfg(debug_assertions)]
    #[test]
    fn debug_build_keeps_tokens_in_private_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("fsg-store-files-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let s = Store::new(dir.clone());
        assert!(s.stored_client_ids().unwrap().is_empty());
        let c = Credentials {
            id_token: "id".into(),
            access_token: "at".into(),
            refresh_token: Some("rt".into()),
            token_type: "Bearer".into(),
            expires_at: 2,
            scopes: vec!["openid".into()],
            saved_at: 1,
        };
        s.save_credentials("oaiapp_b", &c).unwrap();
        s.save_credentials("oaiapp_a", &c).unwrap();
        let file = dir.join("credentials").join("oaiapp_a.json");
        let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(
            s.load_credentials("oaiapp_a")
                .unwrap()
                .refresh_token
                .as_deref(),
            Some("rt")
        );
        assert_eq!(s.stored_client_ids().unwrap(), vec!["oaiapp_a", "oaiapp_b"]);
        s.clear_credentials("oaiapp_a").unwrap();
        s.clear_credentials("oaiapp_a").unwrap();
        assert!(s.load_credentials("oaiapp_a").is_none());
        assert_eq!(s.stored_client_ids().unwrap(), vec!["oaiapp_b"]);
        assert!(s.save_credentials("../oaiapp_x", &c).is_err());
        assert!(s.load_credentials("../oaiapp_b").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    /// #102: the debug build reads and writes its own folder, never the release app's `siwc`.
    #[cfg(debug_assertions)]
    #[test]
    fn debug_build_uses_its_own_data_dir() {
        assert_eq!(super::super::DATA_DIR, "siwc-dev");
    }

    #[test]
    fn host_id_is_stable_and_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("fsg-store-host-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let s = Store::new(dir.clone());
        let a = s.host_id().unwrap();
        let b = s.host_id().unwrap();
        assert_eq!(a, b);
        assert!(a.starts_with("urn:uuid:") && a.len() == "urn:uuid:".len() + 36);
        let mode = fs::metadata(dir.join("host.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn broken_accounts_json_is_kept_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("fsg-store-broken-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let broken = b"{\"active\": \"oaiapp_x\", \"accounts\": [ ";
        fs::write(dir.join("accounts.json"), broken).unwrap();
        let s = Store::new(dir.clone());
        let _ = s.accounts();
        let _ = s.save_accounts(&AccountsFile::default());
        let kept = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("accounts.json.broken")
            })
            .any(|e| fs::read(e.path()).unwrap() == broken);
        let _ = fs::remove_dir_all(&dir);
        assert!(
            kept,
            "the broken accounts.json must be moved aside with its original bytes"
        );
    }

    #[test]
    fn broken_accounts_json_is_an_error() {
        let dir = std::env::temp_dir().join(format!("fsg-store-broken-err-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("accounts.json"), b"not json").unwrap();
        let s = Store::new(dir.clone());
        let first = s.accounts();
        // Moved aside: the next read starts from an empty list (the error was already reported).
        let second = s.accounts();
        let _ = fs::remove_dir_all(&dir);
        let msg = first.expect_err("a broken file must not read as empty");
        assert!(msg.contains("退避"), "{msg}");
        assert!(second.unwrap().accounts.is_empty());
    }

    #[test]
    fn missing_accounts_json_is_empty_and_valid_json_parses() {
        let dir = std::env::temp_dir().join(format!("fsg-store-missing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let s = Store::new(dir.clone());
        assert!(s.accounts().unwrap().accounts.is_empty());
        let a = parse_accounts(r#"{"active":"oaiapp_a","accounts":[{"client_id":"oaiapp_a","subject":"u","email":null,"scopes":[],"plan_enabled":true}]}"#).unwrap();
        assert_eq!(a.active.as_deref(), Some("oaiapp_a"));
        assert_eq!(a.accounts.len(), 1);
        assert!(parse_accounts("{").is_err());
    }
}

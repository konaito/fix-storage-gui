//! Token storage in the macOS Keychain. Compiled only into macOS release builds: the ad-hoc signed
//! debug build (`tauri dev`) gets a new signature on every build, so each keychain read would make
//! macOS ask for the login password (#102). Debug builds keep tokens in files instead (store.rs).

use std::path::Path;

pub const KEYCHAIN_SERVICE: &str = "io.github.konaito.fixstoragegui.siwc";

/// Client ids (keychain account names) of every item stored under [`KEYCHAIN_SERVICE`].
/// Reads attributes only, never the secrets.
pub fn client_ids(_dir: &Path) -> Result<Vec<String>, String> {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    let found = match ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(KEYCHAIN_SERVICE)
        .load_attributes(true)
        .limit(Limit::All)
        .search()
    {
        Ok(r) => r,
        Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => return Ok(vec![]),
        Err(e) => return Err(format!("キーチェーンを検索できません: {e}")),
    };
    let mut ids: Vec<String> = found
        .iter()
        .filter_map(|r| r.simplify_dict())
        .filter(|d| d.get("svce").map(String::as_str) == Some(KEYCHAIN_SERVICE))
        .filter_map(|d| d.get("acct").cloned())
        .filter(|a| !a.is_empty())
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub fn get(_dir: &Path, client_id: &str) -> Option<String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, client_id)
        .ok()?
        .get_password()
        .ok()
}

pub fn set(_dir: &Path, client_id: &str, value: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, client_id)
        .and_then(|e| e.set_password(value))
        .map_err(|e| format!("キーチェーンに保存できません: {e}"))
}

pub fn delete(_dir: &Path, client_id: &str) -> Result<(), String> {
    match keyring::Entry::new(KEYCHAIN_SERVICE, client_id).and_then(|e| e.delete_credential()) {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("キーチェーンから削除できません: {e}")),
    }
}

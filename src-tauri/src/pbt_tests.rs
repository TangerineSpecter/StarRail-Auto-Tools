//! Deterministic property-based tests for Rust historical bug fixes and invariants.

use crate::advisor::fetch::is_fetchable_url;
use crate::error::AppError;
use crate::game_launch::GameCapturePhase;
use crate::inventory::normalizer::{
    canonical_character_name, normalize_import, resolve_equipped_character_id,
};
use crate::inventory::{
    BuildTarget, CharacterBuildPlan, ImportCharacter, ImportLightCone, ImportMetadata, ImportRelic,
    ImportSubstat, InventoryImport, InventoryStore, PageQuery, RelicFilter, SyncManifest,
    SYNC_FORMAT_VERSION,
};
use crate::sync::snapshot::find_snapshot_file;
use crate::sync::transport::{assert_safe_filename, join_remote_path, normalize_remote_directory};
use crate::sync::SyncUploadResult;
use std::collections::HashMap;

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_add(0x9E37_79B9_7F4A_7C15))
    }
    fn next(&mut self) -> u64 {
        let mut z = self.0;
        self.0 = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn u32(&mut self, lo: u32, hi: u32) -> u32 {
        lo + (self.next() as u32) % (hi - lo + 1)
    }
    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[(self.next() as usize) % xs.len()]
    }
}

fn for_all<T: std::fmt::Debug>(
    name: &str,
    seed: u64,
    runs: usize,
    mut gen: impl FnMut(&mut Rng) -> T,
    mut prop: impl FnMut(&T) -> bool,
) {
    let mut rng = Rng::new(seed);
    for i in 0..runs {
        let x = gen(&mut rng);
        assert!(
            prop(&x),
            "PBT \"{name}\" failed (seed={seed}, run={i}): {x:?}"
        );
    }
}

fn make_char(id: u32, name: &str, path: &str) -> ImportCharacter {
    ImportCharacter {
        id,
        name: name.to_owned(),
        path: path.to_owned(),
        level: 80,
        ascension: 6,
        eidolon: 0,
        skills: serde_json::json!({}),
        traces: serde_json::json!({}),
        memosprite: None,
        ability_version: 0,
    }
}

#[test]
fn pbt_multi_path_isolation_and_pearl_normalization() {
    // Covers f95f664 (Pearl 1503), aeac525 (Elation + multi-path), ccac5a3 (Trailblazer & March 7th)
    assert_eq!(canonical_character_name(1503), Some("真珠"));
    let multi_ids = [
        8001u32, 8002, 8003, 8004, 8005, 8006, 8007, 8008, 1001, 1224,
    ];
    let chars: Vec<ImportCharacter> = multi_ids
        .iter()
        .map(|&id| {
            let (name, path) = if id == 1001 || id == 1224 {
                ("三月七", if id == 1001 { "Preservation" } else { "Hunt" })
            } else {
                ("开拓者", "Harmony")
            };
            make_char(id, name, path)
        })
        .collect();
    for_all(
        "multi-path-id-binding",
        20261227,
        80,
        |rng| *rng.pick(&multi_ids),
        |&owner_id| {
            let mut inv = InventoryImport {
                metadata: ImportMetadata {
                    uid: Some(100000001),
                    trailblazer: None,
                },
                characters: chars.clone(),
                light_cones: vec![ImportLightCone {
                    id: 23001,
                    name: "LC".to_owned(),
                    level: 80,
                    ascension: 6,
                    superimposition: 1,
                    location: owner_id.to_string(),
                    equipped_character_id: None,
                    lock: false,
                    _uid: 9001,
                }],
                relics: vec![ImportRelic {
                    set_id: 101,
                    name: "R".to_owned(),
                    slot: "Head".to_owned(),
                    rarity: 5,
                    level: 15,
                    mainstat: "HP".to_owned(),
                    substats: vec![ImportSubstat {
                        key: "SPD".to_owned(),
                        value: 2.3,
                        count: 1,
                        step: 1,
                    }],
                    reroll_substats: None,
                    preview_substats: None,
                    location: owner_id.to_string(),
                    equipped_character_id: None,
                    lock: false,
                    discard: false,
                    _uid: 8001,
                }],
            };
            let _ = normalize_import(&mut inv);
            let lc_loc = inv.light_cones[0].location.clone();
            let rel_loc = inv.relics[0].location.clone();
            let _ = normalize_import(&mut inv);
            inv.light_cones[0].equipped_character_id == Some(owner_id)
                && inv.relics[0].equipped_character_id == Some(owner_id)
                && inv.light_cones[0].location == lc_loc
                && inv.relics[0].location == rel_loc
        },
    );
    assert_eq!(resolve_equipped_character_id("开拓者", None), None);
    assert_eq!(resolve_equipped_character_id("三月七", None), None);
}

#[test]
fn pbt_build_plan_rejects_minimum_above_target() {
    // Covers 4fd75d0
    let path = std::env::temp_dir().join(format!("pbt-plan-{}.sqlite3", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let store = InventoryStore::initialize(path.clone()).unwrap();
    for_all(
        "min-gt-target-rejected",
        42,
        60,
        |rng| {
            let target = rng.u32(10, 200) as f64;
            let extra = rng.u32(1, 50) as f64;
            (target, target + extra)
        },
        |&(target, minimum)| {
            let plan = CharacterBuildPlan {
                character_id: 1003,
                cavern_mode: "fourPiece".to_owned(),
                cavern_set_a: 101,
                cavern_set_b: None,
                planar_set_id: 301,
                main_stats: HashMap::new(),
                targets: vec![BuildTarget {
                    stat_key: "SPD".to_owned(),
                    target,
                    priority: 1,
                    minimum,
                }],
                effective_substats: vec!["SPD".to_owned()],
                note: String::new(),
                substat_weights: HashMap::from([("SPD".to_owned(), 1.0)]),
                min_potential_pct: 40.0,
                spd_target: target,
                game_version: String::new(),
                updated_at: 0,
            };
            matches!(
                store.save_build_plan(&plan),
                Err(AppError::MinExceedsTarget)
            )
        },
    );
    let _ = std::fs::remove_file(path);
}

#[test]
fn pbt_sync_path_traversal_and_serde_contract() {
    // Covers Phase 1 snapshot.rs fix, 278b1a5, bc275be, 70dbc1e
    for name in [
        "",
        "../manifest.json",
        "inventory-..evil.json",
        "a/b.json",
        "a\\b.json",
        "bad\0.json",
    ] {
        assert!(assert_safe_filename(name).is_err(), "accepted {name:?}");
        assert!(join_remote_path("/sync", name).is_err());
        let manifest = SyncManifest {
            format_version: SYNC_FORMAT_VERSION,
            generated_at: 1,
            source: "pbt".to_owned(),
            revision: None,
            files: vec![name.to_owned()],
        };
        assert!(find_snapshot_file(&manifest, "inventory-").is_err());
    }
    assert!(normalize_remote_directory("../escape").is_err());
    assert!(normalize_remote_directory("a\\b").is_err());

    for_all(
        "sync-serde-contract",
        99,
        40,
        |rng| (rng.u32(1, 1000) as i64, rng.u32(1, 1000) as i64),
        |&(local, remote)| {
            let val = serde_json::to_value(SyncUploadResult::Conflict {
                local_generated_at: local,
                remote_generated_at: remote,
                remote_revision: Some("abc".to_owned()),
            })
            .unwrap();
            val.get("status").and_then(|v| v.as_str()) == Some("conflict")
                && val.get("localGeneratedAt").and_then(|v| v.as_i64()) == Some(local)
                && val.get("remoteGeneratedAt").and_then(|v| v.as_i64()) == Some(remote)
                && val.get("remoteRevision").and_then(|v| v.as_str()) == Some("abc")
        },
    );
}

#[test]
fn pbt_pagination_bounds_and_game_launch_terminal_states() {
    // Covers 2f6a2d4, 7513beb
    let path = std::env::temp_dir().join(format!("pbt-page-{}.sqlite3", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let store = InventoryStore::initialize(path.clone()).unwrap();
    for bad_page in [
        PageQuery {
            page: 0,
            page_size: 20,
        },
        PageQuery {
            page: 1,
            page_size: 0,
        },
        PageQuery {
            page: 1,
            page_size: 201,
        },
    ] {
        let res = store.list_relics(&RelicFilter {
            page: bad_page,
            ..RelicFilter::default()
        });
        assert!(matches!(res, Err(AppError::InvalidPage)));
    }
    let _ = std::fs::remove_file(path);

    assert!(GameCapturePhase::Completed.terminal());
    assert!(GameCapturePhase::Failed.terminal());
    assert!(GameCapturePhase::Cancelled.terminal());
    assert!(!GameCapturePhase::PreparingListener.terminal());
}

#[test]
fn pbt_advisor_rejects_private_urls() {
    for url in [
        "http://127.0.0.1/admin",
        "http://10.0.0.5/",
        "http://192.168.1.1/",
        "http://172.16.0.1/",
        "http://localhost:8080/",
        "file:///etc/passwd",
    ] {
        assert!(!is_fetchable_url(url), "unsafe url accepted: {url}");
    }
    assert!(is_fetchable_url(
        "https://www.prydwen.gg/star-rail/characters/firefly"
    ));
}

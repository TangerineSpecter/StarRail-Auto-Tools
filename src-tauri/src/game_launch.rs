mod settings;
#[cfg(windows)]
pub(crate) mod windows;

use std::{
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[cfg(windows)]
use tauri::Emitter;

use crate::{
    direct_read::{self, DirectReadSnapshot},
    error::AppError,
    inventory::InventoryStore,
    sync::{SyncProtocol, SyncSettings, SyncStore},
};

#[cfg(windows)]
use crate::sync;

#[cfg(windows)]
use crate::direct_read::DirectReadPhase;

pub use settings::{GameLaunchDetection, GameLaunchSettings, GameLaunchStore};

#[cfg(windows)]
const GAME_WINDOW_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);
#[cfg(windows)]
const DATA_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(windows)]
const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);
#[cfg(windows)]
const GAME_ENTER_CLICK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GameCapturePhase {
    PreparingListener,
    DownloadingRemoteData,
    LaunchingLauncher,
    StartingGame,
    WaitingForGameWindow,
    EnteringGame,
    WaitingForData,
    UploadingRemoteData,
    Completed,
    Failed,
    Cancelled,
}

impl GameCapturePhase {
    pub(crate) fn terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameCaptureTask {
    pub task_id: String,
    pub phase: GameCapturePhase,
    pub message: String,
    pub terminal: bool,
    pub direct_read: DirectReadSnapshot,
}

#[derive(Clone)]
pub struct GameLaunchRuntime {
    store: GameLaunchStore,
    #[cfg_attr(not(windows), allow(dead_code))]
    inventory: InventoryStore,
    #[cfg_attr(not(windows), allow(dead_code))]
    sync: SyncStore,
    app: AppHandle,
    task: Arc<Mutex<Option<GameCaptureTask>>>,
}

impl GameLaunchRuntime {
    pub fn new(
        store: GameLaunchStore,
        inventory: InventoryStore,
        sync: SyncStore,
        app: AppHandle,
    ) -> Self {
        Self {
            store,
            inventory,
            sync,
            app,
            task: Arc::new(Mutex::new(None)),
        }
    }

    pub fn settings(&self) -> Result<GameLaunchSettings, AppError> {
        self.store.load()
    }

    pub fn save_settings(
        &self,
        settings: GameLaunchSettings,
    ) -> Result<GameLaunchSettings, AppError> {
        self.store.save(settings)
    }

    pub fn detect_launcher(&self) -> GameLaunchDetection {
        settings::detect_launcher()
    }

    pub fn start(&self) -> Result<GameCaptureTask, AppError> {
        if !cfg!(windows) {
            return Err(AppError::Mcp(
                "启动游戏并采集仅支持 Windows 10/11".to_owned(),
            ));
        }
        let mut guard = self.task.lock().map_err(|_| AppError::StateUnavailable)?;
        if let Some(task) = guard.as_ref().filter(|task| !task.terminal) {
            return Ok(task.clone());
        }
        let task = GameCaptureTask {
            task_id: new_task_id(),
            phase: GameCapturePhase::PreparingListener,
            message: "正在初始化游戏数据监听…".to_owned(),
            terminal: false,
            direct_read: snapshot(&self.app)?,
        };
        *guard = Some(task.clone());
        drop(guard);
        let runtime = self.clone();
        let task_id = task.task_id.clone();
        tauri::async_runtime::spawn(async move { runtime.run(task_id).await });
        Ok(task)
    }

    pub fn status(&self, task_id: &str) -> Result<GameCaptureTask, AppError> {
        let mut task = self
            .task
            .lock()
            .map_err(|_| AppError::StateUnavailable)?
            .as_ref()
            .filter(|task| task.task_id == task_id)
            .cloned()
            .ok_or_else(|| AppError::Mcp(format!("找不到启动采集任务：{task_id}")))?;
        task.direct_read = snapshot(&self.app)?;
        Ok(task)
    }

    async fn run(&self, task_id: String) {
        #[cfg(windows)]
        self.run_windows(&task_id).await;
        #[cfg(not(windows))]
        self.update(
            &task_id,
            GameCapturePhase::Failed,
            "启动游戏并采集仅支持 Windows 10/11。",
        );
    }

    #[cfg(windows)]
    async fn run_windows(&self, task_id: &str) {
        if windows::game_is_running() {
            self.update(
                task_id,
                GameCapturePhase::Failed,
                "检测到游戏客户端已在运行；为避免误点当前游戏窗口，请关闭游戏后再启动采集。",
            );
            return;
        }
        let sftp_settings = match self.configured_sftp_sync() {
            Ok(settings) => settings,
            Err(error) => {
                self.update(task_id, GameCapturePhase::Failed, error.to_string());
                return;
            }
        };
        if let Some(settings) = &sftp_settings {
            self.update(
                task_id,
                GameCapturePhase::DownloadingRemoteData,
                "正在从 SFTP 同步站下载远端数据…",
            );
            let local_state = match self.inventory.sync_local_state() {
                Ok(state) => state,
                Err(error) => {
                    self.update(task_id, GameCapturePhase::Failed, error.to_string());
                    return;
                }
            };
            let expected_local_generated_at = local_state.generated_at;
            let downloaded = match sync::download_snapshot_checked(
                settings,
                self.sync.known_hosts_path(),
                local_state,
                None,
            )
            .await
            {
                Ok(Ok(downloaded)) => downloaded,
                Ok(Err(_)) => {
                    self.update(
                        task_id,
                        GameCapturePhase::Failed,
                        "本地数据已有未同步修改；为避免覆盖，请先在软件的数据同步站中处理冲突。",
                    );
                    return;
                }
                Err(error) => {
                    self.update(
                        task_id,
                        GameCapturePhase::Failed,
                        format!("SFTP 下载失败，未启动游戏采集：{error}"),
                    );
                    return;
                }
            };
            let summary = match self.inventory.replace_with_sync_snapshot_at_revision(
                downloaded.snapshot,
                Some(&downloaded.version.revision),
                Some(expected_local_generated_at),
            ) {
                Ok(summary) => summary,
                Err(error) => {
                    self.update(task_id, GameCapturePhase::Failed, error.to_string());
                    return;
                }
            };
            if let Err(error) = direct_read::inventory_changed(&self.app, &summary, false) {
                self.update(task_id, GameCapturePhase::Failed, error.to_string());
                return;
            }
            let _ = self.app.emit("inventory://changed", &summary);
        }
        let baseline = snapshot(&self.app)
            .ok()
            .and_then(|value| value.last_sync_at)
            .unwrap_or(0);
        if let Err(error) = direct_read::start(self.app.clone()) {
            self.update(task_id, GameCapturePhase::Failed, error.to_string());
            return;
        }
        let launcher = match self.configured_launcher_path() {
            Ok(path) => path,
            Err(error) => {
                self.update(task_id, GameCapturePhase::Failed, error.to_string());
                return;
            }
        };
        self.update(
            task_id,
            GameCapturePhase::LaunchingLauncher,
            "正在检查并启动米哈游启动器…",
        );
        let launcher_pid = match windows::start_or_reuse_launcher(&launcher) {
            Ok(pid) => pid,
            Err(error) => {
                self.update(task_id, GameCapturePhase::Failed, error);
                return;
            }
        };
        let game = match self.open_game_from_launcher(task_id, launcher_pid).await {
            Ok(game) => game,
            Err(error) => {
                self.update(task_id, GameCapturePhase::Failed, error);
                return;
            }
        };
        self.wait_for_new_capture(task_id, baseline, game, sftp_settings)
            .await;
    }

    #[cfg(windows)]
    fn configured_sftp_sync(&self) -> Result<Option<SyncSettings>, AppError> {
        Ok(sftp_sync_settings(self.sync.load()?))
    }

    #[cfg(windows)]
    fn configured_launcher_path(&self) -> Result<std::path::PathBuf, AppError> {
        let settings = self.settings()?;
        settings::validate_launcher_path(&settings.launcher_path).map_err(|error| {
            AppError::Mcp(format!(
                "{error}。请在软件设置 → 游戏启动与采集配置启动器位置。"
            ))
        })?;
        Ok(settings.launcher_path.into())
    }

    #[cfg(windows)]
    async fn open_game_from_launcher(
        &self,
        task_id: &str,
        launcher_pid: u32,
    ) -> Result<windows::GameWindow, String> {
        self.update(
            task_id,
            GameCapturePhase::StartingGame,
            "正在点击启动器的“开始游戏”…",
        );
        windows::invoke_launcher_start(launcher_pid).await?;
        self.update(
            task_id,
            GameCapturePhase::WaitingForGameWindow,
            "已请求启动游戏，正在等待游戏客户端窗口…",
        );
        let game = windows::wait_for_game_window(GAME_WINDOW_TIMEOUT).await?;
        self.update(
            task_id,
            GameCapturePhase::EnteringGame,
            "游戏客户端已就绪，正在等待加载；将每 5 秒尝试点击一次“点击进入”…",
        );
        Ok(game)
    }

    #[cfg(windows)]
    async fn wait_for_new_capture(
        &self,
        task_id: &str,
        baseline: i64,
        game: windows::GameWindow,
        sftp_settings: Option<SyncSettings>,
    ) {
        self.update(
            task_id,
            GameCapturePhase::WaitingForData,
            "正在等待登录与背包数据；加载期间将每 5 秒尝试点击一次“点击进入”…",
        );
        let deadline = tokio::time::Instant::now() + DATA_TIMEOUT;
        let mut next_enter_click = tokio::time::Instant::now();
        let mut enter_clicks = 0_u32;
        loop {
            if !windows::game_window_is_open(game) {
                self.finish_and_close_game(
                    task_id,
                    game,
                    GameCapturePhase::Failed,
                    "游戏客户端已关闭，已终止本次数据监听。",
                )
                .await;
                return;
            }
            if tokio::time::Instant::now() >= next_enter_click {
                enter_clicks += 1;
                match windows::click_game_enter(game) {
                    Ok(()) => self.update(
                        task_id,
                        GameCapturePhase::WaitingForData,
                        format!(
                            "已第 {enter_clicks} 次尝试点击“点击进入”，正在等待登录与背包数据…"
                        ),
                    ),
                    Err(error) => self.update(
                        task_id,
                        GameCapturePhase::WaitingForData,
                        format!(
                            "第 {enter_clicks} 次点击“点击进入”失败：{error}；将在 5 秒后重试。"
                        ),
                    ),
                }
                next_enter_click += GAME_ENTER_CLICK_INTERVAL;
            }
            let current = match snapshot(&self.app) {
                Ok(value) => value,
                Err(error) => {
                    self.finish_and_close_game(
                        task_id,
                        game,
                        GameCapturePhase::Failed,
                        error.to_string(),
                    )
                    .await;
                    return;
                }
            };
            if current.requires_account_switch {
                self.finish_and_close_game(
                    task_id,
                    game,
                    GameCapturePhase::Failed,
                    "检测到不同账号，需要在软件内确认账号切换后再重试。",
                )
                .await;
                return;
            }
            if current.phase == DirectReadPhase::Error {
                self.finish_and_close_game(
                    task_id,
                    game,
                    GameCapturePhase::Failed,
                    current.message,
                )
                .await;
                return;
            }
            if current.phase == DirectReadPhase::Ready
                && current.last_sync_at.unwrap_or(0) > baseline
            {
                if let Some(settings) = sftp_settings.as_ref() {
                    self.update(
                        task_id,
                        GameCapturePhase::UploadingRemoteData,
                        "游戏数据已归档，正在上传到 SFTP 同步站…",
                    );
                    let local_snapshot = match self.inventory.sync_snapshot() {
                        Ok(snapshot) => snapshot,
                        Err(error) => {
                            self.finish_and_close_game(
                                task_id,
                                game,
                                GameCapturePhase::Failed,
                                format!("游戏数据已归档，但无法准备 SFTP 上传：{error}"),
                            )
                            .await;
                            return;
                        }
                    };
                    match sync::upload_snapshot_checked(
                        settings,
                        self.sync.known_hosts_path(),
                        local_snapshot.clone(),
                        match self.inventory.sync_local_state() {
                            Ok(state) => state,
                            Err(error) => {
                                self.finish_and_close_game(
                                    task_id,
                                    game,
                                    GameCapturePhase::Failed,
                                    error.to_string(),
                                )
                                .await;
                                return;
                            }
                        },
                        None,
                    )
                    .await
                    {
                        Ok(Ok(version)) => {
                            if let Err(error) = self
                                .inventory
                                .mark_sync_uploaded(local_snapshot.generated_at, &version.revision)
                            {
                                self.finish_and_close_game(
                                    task_id,
                                    game,
                                    GameCapturePhase::Failed,
                                    error.to_string(),
                                )
                                .await;
                                return;
                            }
                        }
                        Ok(Err(_)) => {
                            self.finish_and_close_game(
                                task_id,
                                game,
                                GameCapturePhase::Failed,
                                "游戏数据已归档，但远端已被其他设备更新；请在数据同步站中处理冲突。",
                            )
                            .await;
                            return;
                        }
                        Err(error) => {
                            self.finish_and_close_game(
                                task_id,
                                game,
                                GameCapturePhase::Failed,
                                format!("游戏数据已归档，但 SFTP 上传失败：{error}"),
                            )
                            .await;
                            return;
                        }
                    }
                }
                self.finish_and_close_game(
                    task_id,
                    game,
                    GameCapturePhase::Completed,
                    if sftp_settings.is_some() {
                        "已获取并归档本次游戏数据，且已上传到 SFTP 同步站。"
                    } else {
                        "已获取并归档本次游戏数据。"
                    },
                )
                .await;
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                self.finish_and_close_game(
                    task_id,
                    game,
                    GameCapturePhase::Failed,
                    "60 秒内未收到新的登录或背包数据；请确认账号已登录、已进入游戏且网络正常。",
                )
                .await;
                return;
            }
            let until_next_click =
                next_enter_click.saturating_duration_since(tokio::time::Instant::now());
            tokio::time::sleep(POLL_INTERVAL.min(until_next_click)).await;
        }
    }

    #[cfg(windows)]
    async fn finish_and_close_game(
        &self,
        task_id: &str,
        game: windows::GameWindow,
        phase: GameCapturePhase,
        message: impl Into<String>,
    ) {
        let message = message.into();
        self.update(
            task_id,
            GameCapturePhase::WaitingForData,
            format!("{message} 正在关闭本次启动的游戏客户端…"),
        );
        let close_result = windows::close_game_window(game).await;
        let suffix = match close_result {
            Ok(()) => " 游戏客户端已关闭。".to_owned(),
            Err(error) => format!(" 游戏客户端关闭失败：{error}"),
        };
        self.update(task_id, phase, format!("{message}{suffix}"));
    }

    fn update(&self, task_id: &str, phase: GameCapturePhase, message: impl Into<String>) {
        let direct = snapshot(&self.app).unwrap_or_default();
        if let Ok(mut guard) = self.task.lock() {
            if let Some(task) = guard.as_mut().filter(|task| task.task_id == task_id) {
                task.phase = phase;
                task.message = message.into();
                task.terminal = phase.terminal();
                task.direct_read = direct;
            }
        }
    }
}

fn snapshot(app: &AppHandle) -> Result<DirectReadSnapshot, AppError> {
    app.state::<direct_read::DirectReadState>().snapshot()
}

fn new_task_id() -> String {
    format!(
        "capture-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    )
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn sftp_sync_settings(settings: SyncSettings) -> Option<SyncSettings> {
    (settings.protocol == SyncProtocol::Sftp && settings.sftp.validate().is_ok())
        .then_some(settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phase_terminal_states_are_correct() {
        assert!(GameCapturePhase::Completed.terminal());
        assert!(GameCapturePhase::Failed.terminal());
        assert!(!GameCapturePhase::WaitingForData.terminal());
    }

    #[test]
    fn only_complete_active_sftp_settings_enable_game_capture_sync() {
        let mut complete_sftp = SyncSettings {
            protocol: SyncProtocol::Sftp,
            ..SyncSettings::default()
        };
        complete_sftp.sftp.host = "sftp.example.com".to_owned();
        complete_sftp.sftp.remote_path = "/StarRailTools".to_owned();
        complete_sftp.sftp.username = "user".to_owned();
        complete_sftp.sftp.password = "secret".to_owned();
        assert!(sftp_sync_settings(complete_sftp).is_some());
        assert!(sftp_sync_settings(SyncSettings::default()).is_none());
        assert!(sftp_sync_settings(SyncSettings {
            protocol: SyncProtocol::Sftp,
            ..SyncSettings::default()
        })
        .is_none());
    }
}

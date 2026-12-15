use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn media_command(program: impl AsRef<Path>) -> Command {
    let mut command = Command::new(program.as_ref());
    #[cfg(target_os = "windows")]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

struct AppState {
    active_child: Mutex<Option<Child>>,
    cancel_requested: AtomicBool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportClip {
    path: String,
    source_in: f64,
    source_out: f64,
    #[serde(default)]
    transition_in: ClipTransition,
    #[serde(default = "default_speed")]
    speed: f64,
    #[serde(default)]
    crop: Option<CropRect>,
    #[serde(default = "default_volume")]
    volume: f64,
    #[serde(default)]
    audio_fade_in: f64,
    #[serde(default)]
    audio_fade_out: f64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
enum ClipTransition {
    #[default]
    #[serde(rename = "none")]
    None,
    #[serde(rename = "dissolve")]
    Dissolve,
    #[serde(rename = "fade-black")]
    FadeBlack,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportMusic {
    path: String,
    segments: Vec<ExportMusicSegment>,
    volume: f64,
    fade_in: f64,
    fade_out: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportMusicSegment {
    in_point: f64,
    out_point: f64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryDraft {
    contents: String,
    project_path: Option<String>,
    saved_at: u64,
}

fn default_volume() -> f64 {
    1.0
}

fn default_speed() -> f64 {
    1.0
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CropRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl CropRect {
    fn is_valid(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.x >= 0.0
            && self.y >= 0.0
            && self.x <= 1.0
            && self.y <= 1.0
            && self.width > 0.0
            && self.height > 0.0
            && self.x + self.width <= 1.000001
            && self.y + self.height <= 1.000001
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaInfo {
    duration: f64,
    has_audio: bool,
    width: u32,
    height: u32,
    frame_rate: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioInfo {
    duration: f64,
}

#[derive(Clone, Copy, Debug, Deserialize)]
enum ExportResolution {
    #[serde(rename = "720p")]
    P720,
    #[serde(rename = "1080p")]
    P1080,
    #[serde(rename = "4k")]
    K4,
}

impl ExportResolution {
    fn dimensions(self) -> (u32, u32) {
        match self {
            Self::P720 => (1280, 720),
            Self::P1080 => (1920, 1080),
            Self::K4 => (3840, 2160),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
enum ExportFrameRate {
    #[serde(rename = "source")]
    Source,
    #[serde(rename = "30")]
    Fps30,
    #[serde(rename = "60")]
    Fps60,
}

impl ExportFrameRate {
    fn resolve(self, source_frame_rate: f64) -> f64 {
        match self {
            Self::Source => source_frame_rate,
            Self::Fps30 => 30.0,
            Self::Fps60 => 60.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
enum ExportQuality {
    #[serde(rename = "high")]
    High,
    #[serde(rename = "balanced")]
    Balanced,
    #[serde(rename = "light")]
    Light,
}

impl ExportQuality {
    fn crf(self) -> u8 {
        match self {
            Self::High => 18,
            Self::Balanced => 23,
            Self::Light => 28,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportOptions {
    resolution: ExportResolution,
    frame_rate: ExportFrameRate,
    quality: ExportQuality,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportResult {
    size_bytes: Option<u64>,
    size_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportProgress {
    percent: u8,
    message: String,
}

fn resolve_tool(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let executable = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    let mut candidates = Vec::new();

    if let Ok(resources) = app.path().resource_dir() {
        candidates.push(resources.join("resources").join("ffmpeg").join(&executable));
        candidates.push(resources.join("ffmpeg").join(&executable));
        candidates.push(resources.join(&executable));
    }

    if let Ok(current_dir) = std::env::current_dir() {
        candidates.push(
            current_dir
                .join("src-tauri")
                .join("resources")
                .join("ffmpeg")
                .join(&executable),
        );
    }

    if let Some(path) = candidates.into_iter().find(|candidate| candidate.is_file()) {
        return Ok(path);
    }

    if command_exists(name) {
        return Ok(PathBuf::from(name));
    }

    Err(format!(
        "Не найден компонент {name}. Добавьте FFmpeg в папку src-tauri/resources/ffmpeg или установите его в PATH."
    ))
}

fn command_exists(name: &str) -> bool {
    let executable = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
        .any(|directory| directory.join(&executable).is_file())
}

fn parse_frame_rate(value: &Value) -> Option<f64> {
    let value = value.as_str()?;
    let rate = if let Some((numerator, denominator)) = value.split_once('/') {
        let numerator = numerator.parse::<f64>().ok()?;
        let denominator = denominator.parse::<f64>().ok()?;
        if denominator == 0.0 {
            return None;
        }
        numerator / denominator
    } else {
        value.parse::<f64>().ok()?
    };
    (rate.is_finite() && (1.0..=240.0).contains(&rate)).then_some(rate)
}

fn inspect_file(app: &AppHandle, path: &str) -> Result<MediaInfo, String> {
    let input = Path::new(path);
    if !input.is_file() {
        return Err("Выбранный видеофайл больше не существует.".to_owned());
    }

    let ffprobe = resolve_tool(app, "ffprobe")?;
    let output = media_command(ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,width,height,duration,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
        ])
        .arg(input)
        .output()
        .map_err(|_| "Не удалось запустить ffprobe.".to_owned())?;

    if !output.status.success() {
        return Err(
            "Не удалось прочитать видео. Возможно, файл повреждён или его формат не поддерживается."
                .to_owned(),
        );
    }

    let metadata: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "Не удалось прочитать сведения о видео.".to_owned())?;
    let streams = metadata["streams"]
        .as_array()
        .ok_or_else(|| "Не удалось найти читаемые дорожки видео.".to_owned())?;
    let video = streams
        .iter()
        .find(|stream| stream["codec_type"].as_str() == Some("video"))
        .ok_or_else(|| "В этом файле нет видеодорожки.".to_owned())?;
    let duration = video["duration"]
        .as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .or_else(|| {
            metadata["format"]["duration"]
                .as_str()
                .and_then(|value| value.parse::<f64>().ok())
        })
        .filter(|value| value.is_finite() && *value > 0.0)
        .ok_or_else(|| "Не удалось определить длительность видео.".to_owned())?;
    let width = video["width"]
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| "Не удалось определить разрешение видео.".to_owned())?;
    let height = video["height"]
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| "Не удалось определить разрешение видео.".to_owned())?;
    let frame_rate = parse_frame_rate(&video["avg_frame_rate"])
        .or_else(|| parse_frame_rate(&video["r_frame_rate"]))
        .unwrap_or(30.0);

    Ok(MediaInfo {
        duration,
        has_audio: streams
            .iter()
            .any(|stream| stream["codec_type"].as_str() == Some("audio")),
        width,
        height,
        frame_rate,
    })
}

#[tauri::command]
fn inspect_video(app: AppHandle, path: String) -> Result<MediaInfo, String> {
    inspect_file(&app, &path)
}

#[tauri::command]
fn inspect_audio(app: AppHandle, path: String) -> Result<AudioInfo, String> {
    inspect_audio_file(&app, &path)
}

fn inspect_audio_file(app: &AppHandle, path: &str) -> Result<AudioInfo, String> {
    let input = Path::new(path);
    if !input.is_file() {
        return Err("Выбранный аудиофайл не существует.".to_owned());
    }

    let ffprobe = resolve_tool(app, "ffprobe")?;
    let output = media_command(ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,duration",
            "-of",
            "json",
        ])
        .arg(input)
        .output()
        .map_err(|_| "Не удалось запустить ffprobe.".to_owned())?;
    if !output.status.success() {
        return Err("Не удалось прочитать аудиофайл.".to_owned());
    }

    let metadata: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "Не удалось прочитать сведения об аудиофайле.".to_owned())?;
    let streams = metadata["streams"]
        .as_array()
        .ok_or_else(|| "Не удалось найти читаемую аудиодорожку.".to_owned())?;
    if !streams
        .iter()
        .any(|stream| stream["codec_type"].as_str() == Some("audio"))
    {
        return Err("В этом файле нет аудиодорожки.".to_owned());
    }
    let duration = metadata["format"]["duration"]
        .as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .or_else(|| {
            streams.iter().find_map(|stream| {
                stream["duration"]
                    .as_str()
                    .and_then(|value| value.parse::<f64>().ok())
            })
        })
        .filter(|value| value.is_finite() && *value > 0.0)
        .ok_or_else(|| "Не удалось определить длительность аудиофайла.".to_owned())?;

    Ok(AudioInfo { duration })
}

fn encode_base64(bytes: &[u8]) -> String {
    const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        encoded.push(BASE64[(first >> 2) as usize] as char);
        encoded.push(BASE64[(((first & 0x03) << 4) | (second >> 4)) as usize] as char);
        encoded.push(if chunk.len() > 1 {
            BASE64[(((second & 0x0f) << 2) | (third >> 6)) as usize] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            BASE64[(third & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    encoded
}

fn png_data_url(bytes: &[u8]) -> Result<String, String> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("Не удалось создать изображение дорожки.".to_owned());
    }

    Ok(format!("data:image/png;base64,{}", encode_base64(bytes)))
}

fn generate_video_filmstrip(
    app: &AppHandle,
    path: &str,
    start: f64,
    duration: f64,
) -> Result<String, String> {
    if !start.is_finite() || start < 0.0 || !duration.is_finite() || duration <= 0.0 {
        return Err("Границы видео для миниатюр некорректны.".to_owned());
    }
    if !Path::new(path).is_file() {
        return Err("Видео для миниатюр больше не существует.".to_owned());
    }

    let ffmpeg = resolve_tool(app, "ffmpeg")?;
    let mut command = media_command(ffmpeg);
    command.args(["-hide_banner", "-loglevel", "error", "-nostdin"]);
    for frame_index in 0..8 {
        let timestamp = start + duration * (frame_index as f64 + 0.5) / 8.0;
        command
            .arg("-ss")
            .arg(format!("{timestamp:.6}"))
            .arg("-i")
            .arg(path);
    }

    let mut filters = Vec::with_capacity(9);
    let mut frame_labels = Vec::with_capacity(8);
    for frame_index in 0..8 {
        let label = format!("frame{frame_index}");
        filters.push(format!(
            "[{frame_index}:v:0]select=eq(n\\,0),scale=96:54:force_original_aspect_ratio=increase,crop=96:54,setsar=1,setpts=PTS-STARTPTS[{label}]"
        ));
        frame_labels.push(format!("[{label}]"));
    }
    filters.push(format!("{}hstack=inputs=8[out]", frame_labels.concat()));
    let output = command
        .arg("-filter_complex")
        .arg(filters.join(";"))
        .args([
            "-map",
            "[out]",
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "pipe:1",
        ])
        .output()
        .map_err(|_| "Не удалось запустить FFmpeg для миниатюр.".to_owned())?;
    if !output.status.success() {
        return Err("Не удалось создать миниатюры видео.".to_owned());
    }
    png_data_url(&output.stdout)
}

fn generate_audio_waveform(
    app: &AppHandle,
    path: &str,
    start: f64,
    duration: f64,
) -> Result<String, String> {
    if !start.is_finite() || start < 0.0 || !duration.is_finite() || duration <= 0.0 {
        return Err("Границы аудио для формы волны некорректны.".to_owned());
    }
    if !Path::new(path).is_file() {
        return Err("Аудиофайл для формы волны больше не существует.".to_owned());
    }

    let ffmpeg = resolve_tool(app, "ffmpeg")?;
    let filter = "aformat=channel_layouts=mono,showwavespic=s=1200x36:colors=0x9ca3af:scale=sqrt,format=rgba,colorkey=0x000000:0.02:0[out]";
    let output = media_command(ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-ss"])
        .arg(format!("{start:.6}"))
        .arg("-i")
        .arg(path)
        .arg("-t")
        .arg(format!("{duration:.6}"))
        .args([
            "-filter_complex",
            filter,
            "-map",
            "[out]",
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "pipe:1",
        ])
        .output()
        .map_err(|_| "Не удалось запустить FFmpeg для формы волны.".to_owned())?;
    if !output.status.success() {
        return Err("Не удалось создать форму волны аудио.".to_owned());
    }
    png_data_url(&output.stdout)
}

#[tauri::command]
async fn generate_timeline_filmstrip(
    app: AppHandle,
    path: String,
    start: f64,
    duration: f64,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        generate_video_filmstrip(&app, &path, start, duration)
    })
    .await
    .map_err(|_| "Не удалось обработать миниатюры видео.".to_owned())?
}

#[tauri::command]
async fn generate_timeline_waveform(
    app: AppHandle,
    path: String,
    start: f64,
    duration: f64,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        generate_audio_waveform(&app, &path, start, duration)
    })
    .await
    .map_err(|_| "Не удалось обработать форму волны аудио.".to_owned())?
}

#[tauri::command]
fn missing_media_paths(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| !Path::new(path).is_file())
        .collect()
}

fn recovery_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "Не удалось открыть папку данных Frame.".to_owned())?;
    fs::create_dir_all(&directory)
        .map_err(|_| "Не удалось создать папку восстановления Frame.".to_owned())?;
    Ok(directory.join("recovery.json"))
}

#[tauri::command]
fn save_recovery(
    app: AppHandle,
    contents: String,
    project_path: Option<String>,
    saved_at: u64,
) -> Result<(), String> {
    let path = recovery_file_path(&app)?;
    let draft = RecoveryDraft {
        contents,
        project_path,
        saved_at,
    };
    let serialized = serde_json::to_vec(&draft)
        .map_err(|_| "Не удалось подготовить черновик восстановления.".to_owned())?;
    fs::write(path, serialized)
        .map_err(|_| "Не удалось сохранить черновик восстановления.".to_owned())
}

#[tauri::command]
fn load_recovery(app: AppHandle) -> Result<Option<RecoveryDraft>, String> {
    let path = recovery_file_path(&app)?;
    let contents = match fs::read_to_string(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Не удалось прочитать черновик восстановления.".to_owned()),
    };
    let draft = serde_json::from_str(&contents)
        .map_err(|_| "Черновик восстановления повреждён.".to_owned())?;
    Ok(Some(draft))
}

#[tauri::command]
fn clear_recovery(app: AppHandle) -> Result<(), String> {
    let path = recovery_file_path(&app)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Не удалось удалить черновик восстановления.".to_owned()),
    }
}

fn clip_duration(clip: &ExportClip) -> Result<f64, String> {
    let source_duration = clip.source_out - clip.source_in;
    if !clip.source_in.is_finite()
        || !clip.source_out.is_finite()
        || clip.source_in < 0.0
        || source_duration <= 0.0
    {
        return Err("У каждого клипа должны быть указаны корректные начало и конец.".to_owned());
    }
    if !clip.speed.is_finite() || !(0.25..=2.0).contains(&clip.speed) {
        return Err("Скорость клипа должна быть от 0,25× до 2×.".to_owned());
    }
    if clip.crop.is_some_and(|crop| !crop.is_valid()) {
        return Err("Укажите корректную область кадрирования видео.".to_owned());
    }
    if !clip.volume.is_finite() || !(0.0..=1.0).contains(&clip.volume) {
        return Err("Укажите корректную громкость клипа.".to_owned());
    }
    let duration = source_duration / clip.speed;
    if !clip.audio_fade_in.is_finite()
        || !clip.audio_fade_out.is_finite()
        || clip.audio_fade_in < 0.0
        || clip.audio_fade_out < 0.0
        || clip.audio_fade_in > duration
        || clip.audio_fade_out > duration
    {
        return Err("Укажите корректную длительность появления и затухания звука.".to_owned());
    }
    Ok(duration)
}

fn timeline_duration(clips: &[ExportClip]) -> Result<f64, String> {
    let mut total_duration = 0.0;
    for (index, clip) in clips.iter().enumerate() {
        let duration = clip_duration(clip)?;
        if index == 0 && clip.transition_in != ClipTransition::None {
            return Err("У первого клипа не может быть перехода с предыдущим клипом.".to_owned());
        }
        total_duration += duration;
        if index > 0 && clip.transition_in != ClipTransition::None {
            let previous_duration = clip_duration(&clips[index - 1])?;
            if duration < 0.5 || previous_duration < 0.5 {
                return Err("Для перехода оба фрагмента должны длиться не менее 0,5 с.".to_owned());
            }
            total_duration -= 0.5;
        }
    }
    if !total_duration.is_finite() || total_duration <= 0.0 {
        return Err("Длительность проекта должна быть больше нуля.".to_owned());
    }
    Ok(total_duration)
}

impl ClipTransition {
    fn ffmpeg_name(self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::Dissolve => Some("dissolve"),
            Self::FadeBlack => Some("fadeblack"),
        }
    }
}

fn atempo_filters(speed: f64) -> String {
    let mut remaining = speed;
    let mut filters = Vec::new();
    while remaining < 0.5 {
        filters.push("atempo=0.500000".to_owned());
        remaining /= 0.5;
    }
    while remaining > 2.0 {
        filters.push("atempo=2.000000".to_owned());
        remaining /= 2.0;
    }
    filters.push(format!("atempo={remaining:.6}"));
    filters.join(",")
}

fn music_play_duration(track: &ExportMusic, timeline_duration: f64) -> Result<f64, String> {
    let selected_duration = track.segments.iter().try_fold(0.0, |total, segment| {
        let duration = segment.out_point - segment.in_point;
        if !segment.in_point.is_finite()
            || !segment.out_point.is_finite()
            || segment.in_point < 0.0
            || duration <= 0.0
        {
            return Err("Проверьте границы музыкального фрагмента.".to_owned());
        }
        Ok(total + duration)
    })?;
    if track.path.is_empty()
        || track.segments.is_empty()
        || !selected_duration.is_finite()
        || !track.volume.is_finite()
        || !(0.0..=1.0).contains(&track.volume)
        || !track.fade_in.is_finite()
        || !track.fade_out.is_finite()
        || track.fade_in < 0.0
        || track.fade_out < 0.0
        || track.fade_in > selected_duration
        || track.fade_out > selected_duration
    {
        return Err("Проверьте параметры музыкальной дорожки.".to_owned());
    }
    let duration = selected_duration.min(timeline_duration);
    if duration <= 0.0 {
        return Err("Музыкальная дорожка должна иметь ненулевую длительность.".to_owned());
    }
    Ok(duration)
}

#[cfg(test)]
fn build_filter_graph(
    clips: &[ExportClip],
    has_audio: &[bool],
    options: ExportOptions,
    source_frame_rate: f64,
) -> Result<String, String> {
    let total_duration = timeline_duration(clips)?;
    build_filter_graph_with_music(
        clips,
        has_audio,
        options,
        source_frame_rate,
        None,
        total_duration,
    )
}

fn build_filter_graph_with_music(
    clips: &[ExportClip],
    has_audio: &[bool],
    options: ExportOptions,
    source_frame_rate: f64,
    music: Option<&ExportMusic>,
    total_duration: f64,
) -> Result<String, String> {
    if clips.is_empty() || clips.len() != has_audio.len() {
        return Err("Добавьте хотя бы один корректный видеоклип перед экспортом.".to_owned());
    }
    let measured_duration = timeline_duration(clips)?;
    if (measured_duration - total_duration).abs() > 0.001 {
        return Err("Длительность проекта не совпадает с параметрами экспорта.".to_owned());
    }
    let (width, height) = options.resolution.dimensions();
    let frame_rate = options.frame_rate.resolve(source_frame_rate);
    if !frame_rate.is_finite() || !(1.0..=240.0).contains(&frame_rate) {
        return Err("Не удалось определить корректную частоту кадров для экспорта.".to_owned());
    }

    let mut filters = Vec::new();
    for (index, clip) in clips.iter().enumerate() {
        let duration = clip_duration(clip)?;
        let source_duration = clip.source_out - clip.source_in;
        let crop_filter = clip.crop.map_or_else(String::new, |crop| {
            let width = crop.width.min(1.0 - crop.x);
            let height = crop.height.min(1.0 - crop.y);
            format!(
                "crop=iw*{width:.6}:ih*{height:.6}:iw*{:.6}:ih*{:.6},",
                crop.x, crop.y
            )
        });
        let setpts_filter = if (clip.speed - 1.0).abs() < f64::EPSILON {
            "setpts=PTS-STARTPTS".to_owned()
        } else {
            format!("setpts=(PTS-STARTPTS)/{:.6}", clip.speed)
        };
        filters.push(format!(
            "[{index}:v:0]trim=start={:.6}:duration={source_duration:.6},{setpts_filter},{crop_filter}scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={frame_rate:.6},format=yuv420p,settb=AVTB,setpts=PTS-STARTPTS[v{index}]",
            clip.source_in,
        ));

        if has_audio[index] {
            let mut audio_filter = format!(
                "atrim=start={:.6}:duration={source_duration:.6},asetpts=PTS-STARTPTS",
                clip.source_in
            );
            if (clip.speed - 1.0).abs() >= f64::EPSILON {
                audio_filter.push(',');
                audio_filter.push_str(&atempo_filters(clip.speed));
            }
            audio_filter.push_str(&format!(",volume={:.6}", clip.volume));
            if clip.audio_fade_in > 0.0 {
                audio_filter.push_str(&format!(",afade=t=in:st=0:d={:.6}", clip.audio_fade_in));
            }
            if clip.audio_fade_out > 0.0 {
                audio_filter.push_str(&format!(
                    ",afade=t=out:st={:.6}:d={:.6}",
                    duration - clip.audio_fade_out,
                    clip.audio_fade_out
                ));
            }
            filters.push(format!(
                "[{index}:a:0]{audio_filter},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a{index}]"
            ));
        } else {
            filters.push(format!("aevalsrc=0|0:s=48000:d={duration:.6}[a{index}]"));
        }
    }

    if clips.len() == 1 {
        filters.push("[v0][a0]concat=n=1:v=1:a=1[outv][outa]".to_owned());
    } else {
        let durations = clips
            .iter()
            .map(clip_duration)
            .collect::<Result<Vec<_>, _>>()?;
        let mut current_duration = durations[0];
        let mut current_video = "v0".to_owned();
        let mut current_audio = "a0".to_owned();
        for index in 1..clips.len() {
            let video_label = format!("vjoin{index}");
            let audio_label = format!("ajoin{index}");
            if clips[index].transition_in == ClipTransition::None {
                filters.push(format!(
                    "[{current_video}][v{index}]concat=n=2:v=1:a=0[{video_label}]"
                ));
                filters.push(format!(
                    "[{current_audio}][a{index}]concat=n=2:v=0:a=1[{audio_label}]"
                ));
                current_duration += durations[index];
            } else {
                let transition = clips[index]
                    .transition_in
                    .ffmpeg_name()
                    .ok_or_else(|| "Укажите корректный тип перехода.".to_owned())?;
                filters.push(format!(
                    "[{current_video}][v{index}]xfade=transition={transition}:duration=0.500000:offset={:.6}[{video_label}]",
                    current_duration - 0.5
                ));
                filters.push(format!(
                    "[{current_audio}][a{index}]acrossfade=d=0.500000:c1=tri:c2=tri[{audio_label}]"
                ));
                current_duration += durations[index] - 0.5;
            }
            current_video = video_label;
            current_audio = audio_label;
        }
        filters.push(format!("[{current_video}]null[outv]"));
        filters.push(format!("[{current_audio}]anull[outa]"));
    }
    if let Some(music) = music {
        let music_duration = music_play_duration(music, total_duration)?;
        let music_index = clips.len();
        let mut music_segments = Vec::with_capacity(music.segments.len());
        for (index, segment) in music.segments.iter().enumerate() {
            let duration = segment.out_point - segment.in_point;
            filters.push(format!(
                "[{music_index}:a:0]atrim=start={:.6}:duration={duration:.6},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[amusic{index}]",
                segment.in_point
            ));
            music_segments.push(format!("[amusic{index}]"));
        }
        if music_segments.len() == 1 {
            filters.push(format!("{}anull[amusic]", music_segments[0]));
        } else {
            filters.push(format!(
                "{}concat=n={}:v=0:a=1[amusic]",
                music_segments.join(""),
                music_segments.len()
            ));
        }
        let mut music_filter = format!("[amusic]volume={:.6}", music.volume);
        if music.fade_in > 0.0 {
            music_filter.push_str(&format!(
                ",afade=t=in:st=0:d={:.6}",
                music.fade_in.min(music_duration)
            ));
        }
        let fade_out = music.fade_out.min(music_duration);
        if fade_out > 0.0 {
            music_filter.push_str(&format!(
                ",afade=t=out:st={:.6}:d={fade_out:.6}",
                music_duration - fade_out
            ));
        }
        music_filter.push_str(&format!(
            ",apad=whole_dur={total_duration:.6},atrim=duration={total_duration:.6}[amusic]"
        ));
        filters.push(music_filter);
        filters.push(
            "[outa][amusic]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[outmix]"
                .to_owned(),
        );
    }
    Ok(filters.join(";"))
}

fn temporary_output_path(destination: &Path) -> Result<PathBuf, String> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let stem = destination
        .file_stem()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "Выберите корректное имя файла MP4.".to_owned())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "Не удалось определить системное время.".to_owned())?
        .as_nanos();
    Ok(parent.join(format!(
        ".{stem}.{}.{}.partial.mp4",
        std::process::id(),
        nonce
    )))
}

fn emit_progress(app: &AppHandle, percent: u8, message: impl Into<String>) {
    let _ = app.emit(
        "export-progress",
        ExportProgress {
            percent,
            message: message.into(),
        },
    );
}

#[tauri::command]
fn save_project(path: String, contents: String) -> Result<(), String> {
    fs::write(&path, contents).map_err(|_| "Не удалось сохранить файл проекта.".to_owned())
}

#[tauri::command]
fn load_project(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|_| "Не удалось прочитать файл проекта.".to_owned())
}

#[tauri::command]
async fn export_video(
    app: AppHandle,
    clips: Vec<ExportClip>,
    music: Option<ExportMusic>,
    output_path: String,
    options: ExportOptions,
) -> Result<ExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        export_video_blocking(app.clone(), state, clips, music, output_path, options)
    })
    .await
    .map_err(|_| "Не удалось выполнить задачу экспорта.".to_owned())?
}

fn export_video_blocking(
    app: AppHandle,
    state: State<'_, AppState>,
    clips: Vec<ExportClip>,
    music: Option<ExportMusic>,
    output_path: String,
    options: ExportOptions,
) -> Result<ExportResult, String> {
    if clips.is_empty() {
        return Err("Добавьте хотя бы один клип перед экспортом.".to_owned());
    }

    let destination = PathBuf::from(&output_path);
    if destination
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| !extension.eq_ignore_ascii_case("mp4"))
        .unwrap_or(true)
    {
        return Err("Файл экспорта должен иметь расширение .mp4.".to_owned());
    }
    if destination.exists() {
        return Err(
            "Файл с таким именем уже существует. Выберите другое имя, чтобы не перезаписать его."
                .to_owned(),
        );
    }
    if let Some(parent) = destination.parent() {
        if !parent.is_dir() {
            return Err("Выбранная папка для экспорта не существует.".to_owned());
        }
    }

    let mut audio_tracks = Vec::with_capacity(clips.len());
    let mut source_frame_rate = 30.0;
    for (index, clip) in clips.iter().enumerate() {
        clip_duration(clip)?;
        let media = inspect_file(&app, &clip.path)?;
        if clip.source_out > media.duration + 0.05 {
            return Err(format!(
                "Конец фрагмента выходит за пределы длительности исходного видео."
            ));
        }
        if index == 0 {
            source_frame_rate = media.frame_rate;
        }
        audio_tracks.push(media.has_audio);
    }
    let total_duration = timeline_duration(&clips)?;
    if let Some(music) = music.as_ref() {
        let media = inspect_audio_file(&app, &music.path)?;
        if music
            .segments
            .iter()
            .any(|segment| segment.out_point > media.duration + 0.05)
        {
            return Err("Конец музыкального фрагмента выходит за пределы аудиофайла.".to_owned());
        }
        music_play_duration(music, total_duration)?;
    }

    let ffmpeg = resolve_tool(&app, "ffmpeg")?;
    let filter_graph = build_filter_graph_with_music(
        &clips,
        &audio_tracks,
        options,
        source_frame_rate,
        music.as_ref(),
        total_duration,
    )?;
    let temporary = temporary_output_path(&destination)?;
    let mut command = media_command(ffmpeg);
    command.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"]);
    for clip in &clips {
        command.arg("-i").arg(&clip.path);
    }
    if let Some(music) = music.as_ref() {
        command.arg("-i").arg(&music.path);
    }
    command
        .arg("-filter_complex")
        .arg(&filter_graph)
        .arg("-map")
        .arg("[outv]")
        .arg("-map")
        .arg(if music.is_some() {
            "[outmix]"
        } else {
            "[outa]"
        })
        .args(["-c:v", "libx264", "-preset", "medium", "-crf"])
        .arg(options.quality.crf().to_string())
        .args([
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
            "-nostats",
        ])
        .arg(&temporary)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let (stdout, stderr_reader) = {
        let mut active = state
            .active_child
            .lock()
            .map_err(|_| "Состояние экспорта недоступно.".to_owned())?;
        if active.is_some() {
            return Err("Экспорт уже выполняется.".to_owned());
        }
        state.cancel_requested.store(false, Ordering::SeqCst);
        let mut child = command
            .spawn()
            .map_err(|_| "Не удалось запустить FFmpeg.".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Не удалось получить сведения о ходе экспорта.".to_owned())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Не удалось получить сведения об ошибке экспорта.".to_owned())?;
        *active = Some(child);

        let stderr_reader = thread::spawn(move || {
            let mut message = String::new();
            let _ = BufReader::new(stderr).read_to_string(&mut message);
            message
        });
        (stdout, stderr_reader)
    };

    emit_progress(&app, 0, "Подготовка видео");
    let read_result = (|| -> Result<(), String> {
        for line in BufReader::new(stdout).lines() {
            if state.cancel_requested.load(Ordering::SeqCst) {
                break;
            }
            let line =
                line.map_err(|_| "Не удалось получить сведения о ходе экспорта.".to_owned())?;
            if let Some(value) = line
                .strip_prefix("out_time_us=")
                .or_else(|| line.strip_prefix("out_time_ms="))
            {
                if let Ok(microseconds) = value.parse::<f64>() {
                    let current_time = microseconds / 1_000_000.0;
                    let percent = ((current_time / total_duration) * 100.0)
                        .floor()
                        .clamp(0.0, 99.0) as u8;
                    emit_progress(&app, percent, "Создание MP4");
                }
            }
        }
        Ok(())
    })();

    let mut child = state
        .active_child
        .lock()
        .map_err(|_| "Состояние экспорта недоступно.".to_owned())?
        .take()
        .ok_or_else(|| "Процесс FFmpeg завершился неожиданно.".to_owned())?;
    let wait_result = child.wait();
    let _error_output = stderr_reader
        .join()
        .unwrap_or_else(|_| "Не удалось получить сведения об ошибке экспорта.".to_owned());

    if let Err(error) = read_result {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    if state.cancel_requested.load(Ordering::SeqCst) {
        let _ = fs::remove_file(&temporary);
        emit_progress(&app, 0, "Экспорт отменён");
        return Err("Экспорт отменён.".to_owned());
    }

    let status = match wait_result {
        Ok(status) => status,
        Err(_) => {
            let _ = fs::remove_file(&temporary);
            return Err("Не удалось дождаться завершения FFmpeg.".to_owned());
        }
    };
    if !status.success() {
        let _ = fs::remove_file(&temporary);
        return Err(format!(
            "Не удалось создать видео MP4 (код завершения FFmpeg: {}).",
            status.code().unwrap_or(-1)
        ));
    }

    if fs::rename(&temporary, &destination).is_err() {
        let _ = fs::remove_file(&temporary);
        return Err("Не удалось сохранить созданное видео MP4.".to_owned());
    }

    state.cancel_requested.store(false, Ordering::SeqCst);
    emit_progress(&app, 100, "Экспорт завершён");
    let result = match fs::metadata(&destination) {
        Ok(metadata) => ExportResult {
            size_bytes: Some(metadata.len()),
            size_error: None,
        },
        Err(_) => ExportResult {
            size_bytes: None,
            size_error: Some("Видео сохранено, но размер определить не удалось.".to_owned()),
        },
    };
    Ok(result)
}

#[tauri::command]
fn cancel_export(state: State<'_, AppState>) -> Result<(), String> {
    let mut active = state
        .active_child
        .lock()
        .map_err(|_| "Состояние экспорта недоступно.".to_owned())?;
    if let Some(child) = active.as_mut() {
        state.cancel_requested.store(true, Ordering::SeqCst);
        child
            .kill()
            .map_err(|_| "Не удалось остановить экспорт.".to_owned())?;
    }
    Ok(())
}

#[tauri::command]
fn open_export_folder(path: String) -> Result<(), String> {
    let file = PathBuf::from(path);
    if !file.is_file() {
        return Err("Не удалось найти созданный файл экспорта.".to_owned());
    }

    #[cfg(target_os = "windows")]
    let result = Command::new("explorer.exe")
        .arg(format!("/select,{}", file.display()))
        .spawn();
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg("-R").arg(&file).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = Command::new("xdg-open")
        .arg(
            file.parent()
                .ok_or_else(|| "Не удалось определить папку экспорта.".to_owned())?,
        )
        .spawn();

    result
        .map(|_| ())
        .map_err(|_| "Не удалось открыть папку с файлом экспорта.".to_owned())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            active_child: Mutex::new(None),
            cancel_requested: AtomicBool::new(false),
        })
        .invoke_handler(tauri::generate_handler![
            inspect_video,
            inspect_audio,
            generate_timeline_filmstrip,
            generate_timeline_waveform,
            missing_media_paths,
            save_project,
            load_project,
            save_recovery,
            load_recovery,
            clear_recovery,
            export_video,
            cancel_export,
            open_export_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Frame");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encodes_complete_and_padded_groups() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
    }

    fn export_options() -> ExportOptions {
        ExportOptions {
            resolution: ExportResolution::P1080,
            frame_rate: ExportFrameRate::Fps30,
            quality: ExportQuality::Balanced,
        }
    }

    fn export_clip(source_in: f64, source_out: f64) -> ExportClip {
        ExportClip {
            path: "video.mp4".to_owned(),
            source_in,
            source_out,
            transition_in: ClipTransition::None,
            speed: 1.0,
            crop: None,
            volume: 1.0,
            audio_fade_in: 0.0,
            audio_fade_out: 0.0,
        }
    }

    #[test]
    fn clip_duration_rejects_invalid_trim_points() {
        let clip = export_clip(4.0, 3.0);
        assert!(clip_duration(&clip).is_err());
    }

    #[test]
    fn filter_graph_adds_silent_audio_for_video_without_audio() {
        let clip = export_clip(1.0, 3.5);
        let graph =
            build_filter_graph(&[clip], &[false], export_options(), 30.0).expect("valid graph");
        assert!(graph.contains("aevalsrc=0|0:s=48000:d=2.500000[a0]"));
        assert!(graph.contains("concat=n=1:v=1:a=1[outv][outa]"));
    }

    #[test]
    fn filter_graph_crossfades_adjacent_clips_and_audio() {
        let first = export_clip(0.0, 2.0);
        let mut second = export_clip(0.0, 2.0);
        second.transition_in = ClipTransition::Dissolve;
        let graph = build_filter_graph(&[first, second], &[true, true], export_options(), 30.0)
            .expect("valid transition graph");

        assert!(graph.contains("xfade=transition=dissolve:duration=0.500000:offset=1.500000"));
        assert!(graph.contains("acrossfade=d=0.500000:c1=tri:c2=tri"));
        assert!(graph.contains("[vjoin1]null[outv]"));
        assert!(graph.contains("[ajoin1]anull[outa]"));
    }

    #[test]
    fn filter_graph_supports_fade_through_black_and_rejects_short_clips() {
        let first = export_clip(0.0, 2.0);
        let mut second = export_clip(0.0, 2.0);
        second.transition_in = ClipTransition::FadeBlack;
        let graph = build_filter_graph(&[first, second], &[false, false], export_options(), 30.0)
            .expect("valid fade-through-black graph");
        assert!(graph.contains("xfade=transition=fadeblack"));

        let mut short_clip = export_clip(0.0, 0.4);
        short_clip.transition_in = ClipTransition::FadeBlack;
        assert!(build_filter_graph(
            &[export_clip(0.0, 2.0), short_clip],
            &[false, false],
            export_options(),
            30.0,
        )
        .is_err());
    }

    #[test]
    fn filter_graph_applies_crop_before_scaling() {
        let mut clip = export_clip(0.0, 2.0);
        clip.crop = Some(CropRect {
            x: 0.25,
            y: 0.0,
            width: 0.5,
            height: 1.0,
        });
        let graph =
            build_filter_graph(&[clip], &[false], export_options(), 30.0).expect("valid graph");
        assert!(graph.contains("crop=iw*0.500000:ih*1.000000:iw*0.250000:ih*0.000000,scale="));
    }

    #[test]
    fn filter_graph_rejects_invalid_crop_rectangles() {
        let mut clip = export_clip(0.0, 2.0);
        clip.crop = Some(CropRect {
            x: 0.4,
            y: 0.0,
            width: 0.7,
            height: 1.0,
        });
        assert!(build_filter_graph(&[clip], &[false], export_options(), 30.0).is_err());
    }

    #[test]
    fn filter_graph_applies_clip_volume() {
        let mut clip = export_clip(0.0, 2.0);
        clip.volume = 0.25;
        let graph =
            build_filter_graph(&[clip], &[true], export_options(), 30.0).expect("valid graph");
        assert!(graph.contains("volume=0.250000"));
    }

    #[test]
    fn filter_graph_mixes_background_music_with_fades() {
        let clip = export_clip(0.0, 10.0);
        let music = ExportMusic {
            path: "music.mp3".to_owned(),
            segments: vec![
                ExportMusicSegment {
                    in_point: 0.0,
                    out_point: 4.0,
                },
                ExportMusicSegment {
                    in_point: 4.0,
                    out_point: 30.0,
                },
            ],
            volume: 0.35,
            fade_in: 1.0,
            fade_out: 2.0,
        };
        let graph = build_filter_graph_with_music(
            &[clip],
            &[false],
            export_options(),
            30.0,
            Some(&music),
            10.0,
        )
        .expect("valid graph");

        assert!(graph.contains("[1:a:0]atrim=start=0.000000:duration=4.000000"));
        assert!(graph.contains("[1:a:0]atrim=start=4.000000:duration=26.000000"));
        assert!(graph.contains("[amusic0][amusic1]concat=n=2:v=0:a=1[amusic]"));
        assert!(graph.contains("volume=0.350000"));
        assert!(graph.contains("afade=t=in:st=0:d=1.000000"));
        assert!(graph.contains("afade=t=out:st=8.000000:d=2.000000"));
        assert!(graph.contains("[outa][amusic]amix=inputs=2:duration=first"));
    }

    #[test]
    fn export_options_change_resolution_frame_rate_and_quality() {
        let clip = export_clip(0.0, 2.0);
        let options = ExportOptions {
            resolution: ExportResolution::K4,
            frame_rate: ExportFrameRate::Fps60,
            quality: ExportQuality::High,
        };
        let graph = build_filter_graph(&[clip], &[false], options, 30.0).expect("valid graph");

        assert!(graph.contains("scale=3840:2160"));
        assert!(graph.contains("fps=60.000000"));
        assert_eq!(options.quality.crf(), 18);
    }

    #[test]
    fn source_frame_rate_uses_the_first_video_rate() {
        let clip = export_clip(0.0, 2.0);
        let options = ExportOptions {
            resolution: ExportResolution::P720,
            frame_rate: ExportFrameRate::Source,
            quality: ExportQuality::Balanced,
        };
        let graph = build_filter_graph(&[clip], &[false], options, 23.976).expect("valid graph");
        assert!(graph.contains("scale=1280:720"));
        assert!(graph.contains("fps=23.976000"));
    }

    #[test]
    fn clip_speed_shortens_timeline_and_builds_matching_audio_video_filters() {
        let mut clip = export_clip(1.0, 3.0);
        clip.speed = 0.25;
        clip.audio_fade_in = 0.5;
        clip.audio_fade_out = 0.25;
        let duration = clip_duration(&clip).expect("valid duration");
        let graph =
            build_filter_graph(&[clip], &[true], export_options(), 30.0).expect("valid graph");

        assert_eq!(duration, 8.0);
        assert!(
            graph.contains("trim=start=1.000000:duration=2.000000,setpts=(PTS-STARTPTS)/0.250000")
        );
        assert!(graph.contains("atempo=0.500000,atempo=0.500000"));
        assert!(graph.contains("afade=t=in:st=0:d=0.500000"));
        assert!(graph.contains("afade=t=out:st=7.750000:d=0.250000"));
    }

    #[test]
    fn clip_speed_and_fades_are_validated() {
        let mut clip = export_clip(0.0, 2.0);
        clip.speed = 0.2;
        assert!(clip_duration(&clip).is_err());

        clip.speed = 1.0;
        clip.audio_fade_in = 2.1;
        assert!(clip_duration(&clip).is_err());
    }

    #[test]
    fn parses_ffprobe_rational_frame_rates() {
        let frame_rate = parse_frame_rate(&Value::String("30000/1001".to_owned())).unwrap();
        assert!((frame_rate - 29.97002997).abs() < 0.000001);
        assert_eq!(parse_frame_rate(&Value::String("0/0".to_owned())), None);
    }

    #[test]
    fn deserializes_export_choices_from_the_ui() {
        let options: ExportOptions =
            serde_json::from_str(r#"{"resolution":"4k","frameRate":"source","quality":"high"}"#)
                .expect("valid export options");
        assert!(matches!(options.resolution, ExportResolution::K4));
        assert!(matches!(options.frame_rate, ExportFrameRate::Source));
        assert_eq!(options.quality.crf(), 18);

        let transition: ExportClip = serde_json::from_str(
            r#"{"path":"video.mp4","sourceIn":0,"sourceOut":2,"transitionIn":"fade-black"}"#,
        )
        .expect("valid transition");
        assert_eq!(transition.transition_in, ClipTransition::FadeBlack);
    }

    #[test]
    fn export_quality_presets_use_requested_crf_values() {
        assert_eq!(ExportQuality::High.crf(), 18);
        assert_eq!(ExportQuality::Balanced.crf(), 23);
        assert_eq!(ExportQuality::Light.crf(), 28);
    }
}

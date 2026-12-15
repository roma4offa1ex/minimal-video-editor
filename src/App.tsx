import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  clipAudioVolume,
  clipLength,
  clampClipTrim,
  CLIP_TRANSITION_DURATION,
  cropRectForAspect,
  estimateExportSizeBytes,
  formatFileSize,
  formatTime,
  isValidCropRect,
  locateTimelinePosition,
  musicSegmentLength,
  musicPlaybackVolume,
  musicTrackDuration,
  normalizeClipTransitions,
  removeMusicSegment,
  splitClipAt,
  splitMusicSegmentAt,
  timelineClipStart,
  timelineDuration,
  transitionDuration,
  trimMusicSegment,
  validateMusicTrack,
  validateTimeline,
  type CropRect,
  type ClipTransition,
  type MusicSegment,
  type MusicTrack,
  type MusicTrimEdge,
  type TimelineClip,
} from "./timeline";
import { parseProjectDocument, serializeProject } from "./project";

interface MediaInfo {
  duration: number;
  hasAudio: boolean;
  width: number;
  height: number;
  frameRate: number;
}

interface ExportResult {
  sizeBytes: number | null;
  sizeError: string | null;
}

interface AudioInfo {
  duration: number;
}

interface RecoveryDraft {
  contents: string;
  projectPath: string | null;
  savedAt: number;
}

interface ExportMusic {
  path: string;
  segments: Array<Pick<MusicSegment, "inPoint" | "outPoint">>;
  volume: number;
  fadeIn: number;
  fadeOut: number;
}

interface ExportProgress {
  percent: number;
  message: string;
}

interface ExportOptions {
  resolution: "720p" | "1080p" | "4k";
  frameRate: "source" | "30" | "60";
  quality: "light" | "balanced" | "high";
}

interface ExportClip {
  path: string;
  sourceIn: number;
  sourceOut: number;
  speed: number;
  crop: CropRect | null;
  volume: number;
  audioFadeIn: number;
  audioFadeOut: number;
  transitionIn: ClipTransition;
}

interface TimelineSegment {
  index: number;
  left: number;
  width: number;
  startTime: number;
}

interface TimelinePreviewSource {
  key: string;
  path: string;
  start: number;
  duration: number;
}

const TIMELINE_GAP = 4;
const TIMELINE_MIN_CLIP_WIDTH = 80;
const TIMELINE_TRACK_LABEL_WIDTH = 70;
const TIMELINE_SNAP_TOLERANCE_PX = 8;

function timelineContentWidthAtScale(
  clips: TimelineClip[],
  musicSegmentDurations: number[],
  scale: number,
): number {
  let videoRight = TIMELINE_TRACK_LABEL_WIDTH;
  clips.forEach((clip, index) => {
    videoRight += Math.max(TIMELINE_MIN_CLIP_WIDTH, clipLength(clip) * scale);
    if (index < clips.length - 1) {
      const overlap = transitionDuration(clips[index + 1].transitionIn) * scale;
      videoRight += overlap > 0 ? -overlap : TIMELINE_GAP;
    }
  });
  const videoWidth = videoRight + 44;
  const musicWidth = musicSegmentDurations.length
    ? TIMELINE_TRACK_LABEL_WIDTH +
      musicSegmentDurations.reduce(
        (total, duration) =>
          total + Math.max(TIMELINE_MIN_CLIP_WIDTH, duration * scale),
        0,
      ) +
      Math.max(0, musicSegmentDurations.length - 1) * TIMELINE_GAP +
      2
    : 1;
  return Math.max(1, videoWidth, musicWidth);
}

function timelineFilmstripKey(clip: TimelineClip): string {
  return JSON.stringify([clip.id, clip.path, clip.sourceIn, clip.sourceOut]);
}

function projectNameFromPath(path: string): string {
  return path.split(/[\\/]/).pop()?.replace(/\.frame$/i, "") || "Проект без названия";
}

function projectFilename(name: string): string {
  const safeName =
    name.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/[. ]+$/g, "") ||
    "Проект без названия";
  return `${safeName}.frame`;
}

function FrameMark({ className }: { className: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 1024 1024"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="64" y="64" width="896" height="896" rx="208" fill="#20271d" />
      <rect
        x="220"
        y="188"
        width="584"
        height="445"
        rx="76"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="52"
      />
      <path d="M451 318v185l157-92.5z" fill="#eef2e7" />
      <path
        d="M220 742h584"
        fill="none"
        stroke="#65715b"
        strokeWidth="52"
        strokeLinecap="round"
      />
      <path
        d="M220 742h246"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="52"
        strokeLinecap="round"
      />
      <path
        d="M520 674v136"
        fill="none"
        stroke="#eef2e7"
        strokeWidth="28"
        strokeLinecap="round"
      />
      <circle cx="520" cy="674" r="24" fill="#eef2e7" />
    </svg>
  );
}

interface PendingSeek {
  clipId: string;
  sourceTime: number;
}

interface TrimDrag {
  clipId: string;
  edge: "start" | "end";
  startX: number;
  initialSourceIn: number;
  initialSourceOut: number;
  secondsPerPixel: number;
}

interface MusicTrimDrag {
  segmentId: string;
  edge: MusicTrimEdge;
  startX: number;
  initialSegment: MusicSegment;
  secondsPerPixel: number;
}

type ExportDialogPhase = "settings" | "rendering" | "complete" | "cancelled" | "failed";

interface SnapGuide {
  x: number;
  time: number;
}

interface TimelineSnapPoint extends SnapGuide {
  owner: string;
}

type CropHandle = "move" | "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
type CropAspectPreset = "free" | "original" | "16:9" | "9:16" | "1:1";
type WorkspacePanel = "media" | "inspector";

interface WorkspacePanelWidths {
  media: number;
  inspector: number;
}

interface WorkspaceResizeDrag {
  panel: WorkspacePanel;
  startX: number;
  initialWidth: number;
}

interface CropDrag {
  handle: CropHandle;
  startX: number;
  startY: number;
  frameWidth: number;
  frameHeight: number;
  initial: CropRect;
}

interface EditTransaction {
  before: ProjectSnapshot;
  changed: boolean;
}

interface ProjectSnapshot {
  clips: TimelineClip[];
  musicTrack: MusicTrack | null;
}

interface CropImageFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

const HISTORY_LIMIT = 100;
const DEFAULT_WORKSPACE_WIDTHS: WorkspacePanelWidths = { media: 236, inspector: 272 };
const MIN_MEDIA_PANEL_WIDTH = 180;
const MAX_MEDIA_PANEL_WIDTH = 420;
const MIN_INSPECTOR_PANEL_WIDTH = 220;
const MAX_INSPECTOR_PANEL_WIDTH = 420;
const MIN_PREVIEW_PANEL_WIDTH = 360;
const WORKSPACE_DIVIDER_WIDTH = 8;
const FULL_CROP: CropRect = { x: 0, y: 0, width: 1, height: 1 };
const CROP_HANDLES: { handle: CropHandle; label: string }[] = [
  { handle: "nw", label: "Изменить левый верхний угол кадрирования" },
  { handle: "n", label: "Изменить верхнюю границу кадрирования" },
  { handle: "ne", label: "Изменить правый верхний угол кадрирования" },
  { handle: "e", label: "Изменить правую границу кадрирования" },
  { handle: "se", label: "Изменить правый нижний угол кадрирования" },
  { handle: "s", label: "Изменить нижнюю границу кадрирования" },
  { handle: "sw", label: "Изменить левый нижний угол кадрирования" },
  { handle: "w", label: "Изменить левую границу кадрирования" },
];
const CROP_ASPECT_OPTIONS: { value: CropAspectPreset; label: string }[] = [
  { value: "free", label: "Свободно" },
  { value: "original", label: "Исходное" },
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
  { value: "1:1", label: "1:1" },
];

function cloneClips(clips: TimelineClip[]): TimelineClip[] {
  return clips.map((clip) => ({ ...clip, crop: clip.crop ? { ...clip.crop } : null }));
}

function cloneMusicTrack(track: MusicTrack | null): MusicTrack | null {
  return track ? { ...track, segments: track.segments.map((segment) => ({ ...segment })) } : null;
}

function workspacePanelBounds(
  panel: WorkspacePanel,
  widths: WorkspacePanelWidths,
  workspaceWidth: number,
): { min: number; max: number } {
  const isMedia = panel === "media";
  const min = isMedia ? MIN_MEDIA_PANEL_WIDTH : MIN_INSPECTOR_PANEL_WIDTH;
  const max = isMedia ? MAX_MEDIA_PANEL_WIDTH : MAX_INSPECTOR_PANEL_WIDTH;
  const otherPanelWidth = isMedia ? widths.inspector : widths.media;
  const available = workspaceWidth - otherPanelWidth - MIN_PREVIEW_PANEL_WIDTH -
    WORKSPACE_DIVIDER_WIDTH * 2;
  return { min, max: Math.max(min, Math.min(max, Math.floor(available))) };
}

function fitWorkspacePanelWidths(
  widths: WorkspacePanelWidths,
  workspaceWidth: number,
): WorkspacePanelWidths {
  const mediaBounds = workspacePanelBounds("media", widths, workspaceWidth);
  const media = Math.max(mediaBounds.min, Math.min(mediaBounds.max, widths.media));
  const inspectorBounds = workspacePanelBounds(
    "inspector",
    { ...widths, media },
    workspaceWidth,
  );
  const inspector = Math.max(
    inspectorBounds.min,
    Math.min(inspectorBounds.max, widths.inspector),
  );
  return media === widths.media && inspector === widths.inspector
    ? widths
    : { media, inspector };
}

function localizedError(error: unknown, fallback: string): string {
  const message = String(error);
  return /[А-Яа-яЁё]/.test(message) ? message : fallback;
}

function isSupportedVideoPath(path: string): boolean {
  return /\.(mp4|mov|mkv|webm|avi)$/i.test(path);
}

function App() {
  const [clips, setClips] = useState<TimelineClip[]>([]);
  const [musicTrack, setMusicTrack] = useState<MusicTrack | null>(null);
  const [projectPath, setProjectPath] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("Проект без названия");
  const [projectNameDraft, setProjectNameDraft] = useState("Проект без названия");
  const [editingProjectName, setEditingProjectName] = useState(false);
  const [historyAvailability, setHistoryAvailability] = useState({
    canUndo: false,
    canRedo: false,
  });
  const [previewIndex, setPreviewIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [musicSelected, setMusicSelected] = useState(false);
  const [selectedMusicSegmentId, setSelectedMusicSegmentId] = useState<string | null>(null);
  const [mediaTab, setMediaTab] = useState<"video" | "audio">("video");
  const [inspectorTab, setInspectorTab] = useState<"video" | "audio">("video");
  const [busy, setBusy] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [recoveryPending, setRecoveryPending] = useState(false);
  const [recoveryDraft, setRecoveryDraft] = useState<RecoveryDraft | null>(null);
  const [missingMediaPaths, setMissingMediaPaths] = useState<Set<string>>(new Set());
  const [workspacePanelWidths, setWorkspacePanelWidths] = useState<WorkspacePanelWidths>(
    DEFAULT_WORKSPACE_WIDTHS,
  );
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [exportDialogPhase, setExportDialogPhase] = useState<ExportDialogPhase>("settings");
  const [exportOutputPath, setExportOutputPath] = useState<string | null>(null);
  const [exportError, setExportError] = useState("");
  const [exportOptions, setExportOptions] = useState<ExportOptions>({
    resolution: "1080p",
    frameRate: "source",
    quality: "balanced",
  });
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [snapGuide, setSnapGuide] = useState<SnapGuide | null>(null);
  const [notice, setNoticeText] = useState("");
  const [noticeIsError, setNoticeIsError] = useState(false);
  const [fileDragActive, setFileDragActive] = useState(false);
  const [timelineFilmstrips, setTimelineFilmstrips] = useState<Record<string, string>>({});
  const [timelineFilmstripFailures, setTimelineFilmstripFailures] = useState<
    Record<string, boolean>
  >({});
  const [timelineWaveforms, setTimelineWaveforms] = useState<
    Record<string, { src: string }>
  >({});
  const [timelineWaveformFailures, setTimelineWaveformFailures] = useState<
    Record<string, boolean>
  >({});
  const setNotice = useCallback((message: string) => {
    setNoticeText(message);
    setNoticeIsError(false);
  }, []);
  const setErrorNotice = useCallback((message: string) => {
    setNoticeText(message);
    setNoticeIsError(true);
  }, []);
  const [timelineScale, setTimelineScale] = useState(50);
  const [cropModeClipId, setCropModeClipId] = useState<string | null>(null);
  const [cropDraft, setCropDraft] = useState<CropRect | null>(null);
  const [cropAspect, setCropAspect] = useState<CropAspectPreset>("free");
  const [cropImageFrame, setCropImageFrame] = useState<CropImageFrame>({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  });
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const musicTrackRef = useRef(musicTrack);
  musicTrackRef.current = musicTrack;
  const recoveryRevisionRef = useRef(0);
  const savedProjectContentRef = useRef(
    serializeProject([], null, "Проект без названия"),
  );
  const historyRef = useRef<{ past: ProjectSnapshot[]; future: ProjectSnapshot[] }>({
    past: [],
    future: [],
  });
  const editTransactionRef = useRef<EditTransaction | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const transitionVideoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const previewStageRef = useRef<HTMLDivElement>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const workspaceResizeRef = useRef<WorkspaceResizeDrag | null>(null);
  const advancedClipId = useRef<string | null>(null);
  const pendingSeekRef = useRef<PendingSeek | null>(null);
  const pendingPlayheadRef = useRef<number | null>(null);
  const trimDragRef = useRef<TrimDrag | null>(null);
  const musicTrimDragRef = useRef<MusicTrimDrag | null>(null);
  const timelineFilmstripAttemptedRef = useRef(new Set<string>());
  const timelineFilmstripQueueRef = useRef(Promise.resolve());
  const timelineWaveformAttemptedRef = useRef(new Set<string>());
  const cropDragRef = useRef<CropDrag | null>(null);
  const timelineScrubbingRef = useRef(false);
  const cancelExportRequestedRef = useRef(false);
  const desktop = isTauri();
  const activeClip = clips[previewIndex];
  const activeClipHasTransition =
    (activeClip?.transitionIn !== undefined && activeClip.transitionIn !== "none") ||
    (clips[previewIndex + 1]?.transitionIn !== undefined &&
      clips[previewIndex + 1]?.transitionIn !== "none");
  const minimumTrimDuration = activeClip
    ? Math.min(
        activeClip.duration,
        (activeClipHasTransition ? CLIP_TRANSITION_DURATION : 0.1) * activeClip.speed,
      )
    : 0.1;
  const transitionBoundaryIndex =
    previewIndex > 0 ? previewIndex : previewIndex + 1;
  const hasTransitionNeighbor =
    Boolean(activeClip) && transitionBoundaryIndex < clips.length;
  const transitionBoundaryValid =
    hasTransitionNeighbor &&
    transitionBoundaryIndex > 0 &&
    clipLength(clips[transitionBoundaryIndex - 1]) >= CLIP_TRANSITION_DURATION &&
    clipLength(clips[transitionBoundaryIndex]) >= CLIP_TRANSITION_DURATION;
  const selectedTransition =
    hasTransitionNeighbor
      ? clips[transitionBoundaryIndex].transitionIn ?? "none"
      : "none";
  const totalDuration = useMemo(() => timelineDuration(clips), [clips]);
  const timelineError = useMemo(() => validateTimeline(clips), [clips]);
  const musicError = useMemo(() => validateMusicTrack(musicTrack), [musicTrack]);
  const musicDuration = musicTrack ? musicTrackDuration(musicTrack) : 0;
  const musicFadeMax = musicTrack
    ? Math.min(10, musicDuration)
    : 0;
  const projectContent = useMemo(
    () => serializeProject(clips, musicTrack, projectName),
    [clips, musicTrack, projectName],
  );
  const projectDirty = projectContent !== savedProjectContentRef.current;
  const mediaPaths = useMemo(
    () => [...new Set([...clips.map((clip) => clip.path), ...(musicTrack ? [musicTrack.path] : [])])],
    [clips, musicTrack],
  );
  const mediaPathsKey = JSON.stringify(mediaPaths);
  const timelineSegments = useMemo<TimelineSegment[]>(() => {
    let left = TIMELINE_TRACK_LABEL_WIDTH;
    return clips.map((clip, index) => {
      const width = Math.max(TIMELINE_MIN_CLIP_WIDTH, clipLength(clip) * timelineScale);
      const segment = {
        index,
        left,
        width,
        startTime: timelineClipStart(clips, index),
      };
      left += width;
      if (index < clips.length - 1) {
        const overlap = transitionDuration(clips[index + 1].transitionIn) * timelineScale;
        left += overlap > 0 ? -overlap : TIMELINE_GAP;
      }
      return segment;
    });
  }, [clips, timelineScale]);
  const timelinePreviewSources = useMemo(
    () =>
      clips.map((clip): TimelinePreviewSource => ({
        key: timelineFilmstripKey(clip),
        path: clip.path,
        start: clip.sourceIn,
        duration: clip.sourceOut - clip.sourceIn,
      })),
    [clips],
  );
  const timelinePreviewSourcesKey = JSON.stringify(timelinePreviewSources);
  const selectedMusicSegment =
    musicTrack?.segments.find((segment) => segment.id === selectedMusicSegmentId) ??
    musicTrack?.segments[0] ??
    null;
  const timelineWaveformSources = musicTrack
    ? musicTrack.segments.map((segment) => ({
        key: JSON.stringify([musicTrack.path, segment.id, segment.inPoint, segment.outPoint]),
        path: musicTrack.path,
        start: segment.inPoint,
        duration: musicSegmentLength(segment),
      }))
    : [];
  const timelineWaveformSourcesKey = JSON.stringify(timelineWaveformSources);
  const displayedMusicDuration = musicTrack
    ? Math.min(musicDuration, totalDuration || musicTrack.duration)
    : 0;
  const displayedMusicSegments: Array<{
    segment: MusicSegment;
    duration: number;
    start: number;
  }> = [];
  let musicTimeRemaining = displayedMusicDuration;
  let musicTimelineStart = 0;
  for (const segment of musicTrack?.segments ?? []) {
    if (musicTimeRemaining <= 0) break;
    const duration = Math.min(musicSegmentLength(segment), musicTimeRemaining);
    displayedMusicSegments.push({ segment, duration, start: musicTimelineStart });
    musicTimeRemaining -= duration;
    musicTimelineStart += duration;
  }
  const timelineWidth = timelineContentWidthAtScale(
    clips,
    displayedMusicSegments.map(({ duration }) => duration),
    timelineScale,
  );
  const playheadLocation = locateTimelinePosition(clips, playhead);
  const activeTransition = playheadLocation?.transition ?? null;
  const activeSegment = timelineSegments[previewIndex];
  const activeLength = activeClip ? clipLength(activeClip) : 0;
  const transitionIncomingClip = activeTransition
    ? clips[activeTransition.toClipIndex]
    : undefined;
  const transitionProgress = activeTransition?.progress ?? 0;
  const outgoingTransitionOpacity =
    activeTransition?.type === "fade-black"
      ? transitionProgress < 0.5
        ? 1 - transitionProgress * 2
        : 0
      : 1;
  const incomingTransitionOpacity =
    activeTransition?.type === "fade-black"
      ? transitionProgress < 0.5
        ? 0
        : (transitionProgress - 0.5) * 2
      : transitionProgress;
  const transitionBlackOpacity =
    activeTransition?.type === "fade-black"
      ? transitionProgress < 0.5
        ? transitionProgress * 2
        : (1 - transitionProgress) * 2
      : 0;
  const playheadFraction =
    activeLength > 0 && activeSegment
      ? Math.min(
          1,
          Math.max(0, (playhead - activeSegment.startTime) / activeLength),
        )
      : 0;
  const playheadLeft = activeSegment
    ? activeSegment.left + activeSegment.width * playheadFraction
    : 0;
  const timelineSnapPoints: TimelineSnapPoint[] = timelineSegments.flatMap((segment) => {
    const clip = clips[segment.index];
    return [
      { time: segment.startTime, x: segment.left, owner: clip.id },
      {
        time: segment.startTime + clipLength(clip),
        x: segment.left + segment.width,
        owner: clip.id,
      },
    ];
  });
  let audioSnapLeft = TIMELINE_TRACK_LABEL_WIDTH;
  displayedMusicSegments.forEach(({ segment, duration, start }) => {
    const width = Math.max(TIMELINE_MIN_CLIP_WIDTH, duration * timelineScale);
    timelineSnapPoints.push(
      { time: start, x: audioSnapLeft, owner: `music:${segment.id}` },
      { time: start + duration, x: audioSnapLeft + width, owner: `music:${segment.id}` },
    );
    audioSnapLeft += width + TIMELINE_GAP;
  });
  const progressPercent =
    totalDuration > 0 ? Math.min(100, Math.max(0, (playhead / totalDuration) * 100)) : 0;
  const cropMode = cropModeClipId === activeClip?.id && activeClip !== undefined;
  const previewCrop = activeClip && !cropMode ? activeClip.crop : null;
  const workspaceWidth = workspaceRef.current?.clientWidth || window.innerWidth;
  const mediaPanelBounds = workspacePanelBounds(
    "media",
    workspacePanelWidths,
    workspaceWidth,
  );
  const inspectorPanelBounds = workspacePanelBounds(
    "inspector",
    workspacePanelWidths,
    workspaceWidth,
  );

  useEffect(() => {
    setInspectorTab("video");
  }, [activeClip?.id, musicSelected]);

  function beginWorkspaceResize(
    event: ReactPointerEvent<HTMLDivElement>,
    panel: WorkspacePanel,
  ) {
    if (event.button !== 0) return;
    event.preventDefault();
    workspaceResizeRef.current = {
      panel,
      startX: event.clientX,
      initialWidth: workspacePanelWidths[panel],
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function continueWorkspaceResize(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = workspaceResizeRef.current;
    if (!drag) return;
    const delta = event.clientX - drag.startX;
    const panelDelta = drag.panel === "media" ? delta : -delta;
    const bounds = workspacePanelBounds(
      drag.panel,
      workspacePanelWidths,
      workspaceRef.current?.clientWidth || window.innerWidth,
    );
    const width = Math.max(
      bounds.min,
      Math.min(bounds.max, Math.round(drag.initialWidth + panelDelta)),
    );
    setWorkspacePanelWidths((current) =>
      current[drag.panel] === width ? current : { ...current, [drag.panel]: width },
    );
  }

  function endWorkspaceResize() {
    workspaceResizeRef.current = null;
  }

  function handleWorkspaceResizeKeyDown(
    event: ReactKeyboardEvent<HTMLDivElement>,
    panel: WorkspacePanel,
  ) {
    const bounds = workspacePanelBounds(panel, workspacePanelWidths, workspaceWidth);
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const width = event.key === "Home" ? bounds.min : bounds.max;
      setWorkspacePanelWidths((current) => ({ ...current, [panel]: width }));
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const increasing = panel === "media"
      ? event.key === "ArrowRight"
      : event.key === "ArrowLeft";
    const step = event.shiftKey ? 48 : 12;
    const width = Math.max(
      bounds.min,
      Math.min(bounds.max, workspacePanelWidths[panel] + (increasing ? step : -step)),
    );
    setWorkspacePanelWidths((current) =>
      current[panel] === width ? current : { ...current, [panel]: width },
    );
  }

  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? workspace.clientWidth;
      setWorkspacePanelWidths((current) => fitWorkspacePanelWidths(current, width));
    });
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!desktop) return;
    const timeout = window.setTimeout(() => {
      timelineFilmstripQueueRef.current = timelineFilmstripQueueRef.current.then(async () => {
        for (const { key, path, start, duration } of timelinePreviewSources) {
          if (timelineFilmstripAttemptedRef.current.has(key)) continue;
          timelineFilmstripAttemptedRef.current.add(key);
          try {
            const src = await invoke<string>("generate_timeline_filmstrip", {
              path,
              start,
              duration,
            });
            setTimelineFilmstrips((current) => ({ ...current, [key]: src }));
          } catch {
            setTimelineFilmstripFailures((current) => ({ ...current, [key]: true }));
          }
        }
      });
    });
    return () => window.clearTimeout(timeout);
  }, [desktop, timelinePreviewSourcesKey]);

  useEffect(() => {
    if (!desktop || timelineWaveformSources.length === 0) {
      setTimelineWaveforms({});
      setTimelineWaveformFailures({});
      timelineWaveformAttemptedRef.current.clear();
      return;
    }

    let cancelled = false;
    const timeout = window.setTimeout(() => {
      void (async () => {
        for (const source of timelineWaveformSources) {
          if (cancelled) return;
          if (timelineWaveformAttemptedRef.current.has(source.key)) continue;
          setTimelineWaveformFailures((current) => ({ ...current, [source.key]: false }));
          try {
            const src = await invoke<string>("generate_timeline_waveform", {
              path: source.path,
              start: source.start,
              duration: source.duration,
            });
            if (cancelled) return;
            timelineWaveformAttemptedRef.current.add(source.key);
            setTimelineWaveforms((current) => ({ ...current, [source.key]: { src } }));
          } catch {
            if (cancelled) return;
            timelineWaveformAttemptedRef.current.add(source.key);
            setTimelineWaveformFailures((current) => ({ ...current, [source.key]: true }));
          }
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [desktop, timelineWaveformSourcesKey]);

  useEffect(() => {
    if (!desktop) {
      setRecoveryReady(true);
      return;
    }

    let cancelled = false;
    void invoke<RecoveryDraft | null>("load_recovery")
      .then((draft) => {
        if (cancelled || !draft) return;
        try {
          parseProjectDocument(draft.contents);
          setRecoveryDraft(draft);
          setRecoveryPending(true);
        } catch {
          setErrorNotice("Найденный черновик восстановления повреждён и не может быть открыт.");
          void invoke("clear_recovery").catch((error) => {
            setErrorNotice(localizedError(error, "Не удалось удалить повреждённый черновик."));
          });
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setErrorNotice(localizedError(error, "Не удалось проверить черновик восстановления."));
        }
      })
      .finally(() => {
        if (!cancelled) setRecoveryReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [desktop]);

  useEffect(() => {
    if (!desktop || !recoveryReady || recoveryPending || projectBusy || busy || !projectDirty) {
      return;
    }
    const revision = ++recoveryRevisionRef.current;
    const timeout = window.setTimeout(() => {
      if (revision !== recoveryRevisionRef.current) return;
      void invoke("save_recovery", {
        contents: projectContent,
        projectPath,
        savedAt: Date.now(),
      }).catch((error) => {
        setErrorNotice(localizedError(error, "Не удалось сохранить черновик восстановления."));
      });
    }, 2000);
    return () => {
      window.clearTimeout(timeout);
      recoveryRevisionRef.current += 1;
    };
  }, [
    desktop,
    recoveryReady,
    recoveryPending,
    projectBusy,
    busy,
    projectDirty,
    projectContent,
    projectPath,
  ]);

  useEffect(() => {
    if (!desktop || mediaPaths.length === 0) {
      setMissingMediaPaths(new Set());
      return;
    }
    let cancelled = false;
    void invoke<string[]>("missing_media_paths", { paths: mediaPaths })
      .then((paths) => {
        if (!cancelled) setMissingMediaPaths(new Set(paths));
      })
      .catch((error) => {
        if (!cancelled) {
          setErrorNotice(localizedError(error, "Не удалось проверить расположение медиафайлов."));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [desktop, mediaPathsKey]);

  function syncHistoryAvailability() {
    setHistoryAvailability({
      canUndo: historyRef.current.past.length > 0,
      canRedo: historyRef.current.future.length > 0,
    });
  }

  function snapshotProject(): ProjectSnapshot {
    return {
      clips: cloneClips(clipsRef.current),
      musicTrack: cloneMusicTrack(musicTrackRef.current),
    };
  }

  function saveUndoSnapshot(snapshot: ProjectSnapshot) {
    historyRef.current.past.push({
      clips: cloneClips(snapshot.clips),
      musicTrack: cloneMusicTrack(snapshot.musicTrack),
    });
    if (historyRef.current.past.length > HISTORY_LIMIT) {
      historyRef.current.past.shift();
    }
    historyRef.current.future = [];
    syncHistoryAvailability();
  }

  function commitClips(
    update: TimelineClip[] | ((current: TimelineClip[]) => TimelineClip[]),
  ) {
    const current = clipsRef.current;
    const next = typeof update === "function" ? update(current) : update;
    if (next === current) return;
    if (editTransactionRef.current) {
      editTransactionRef.current.changed = true;
    } else {
      saveUndoSnapshot(snapshotProject());
    }
    clipsRef.current = next;
    setClips(next);
  }

  function commitMusicTrack(next: MusicTrack | null) {
    const current = musicTrackRef.current;
    if (current === next) return;
    if (editTransactionRef.current) {
      editTransactionRef.current.changed = true;
    } else {
      saveUndoSnapshot(snapshotProject());
    }
    musicTrackRef.current = cloneMusicTrack(next);
    setMusicTrack(cloneMusicTrack(next));
  }

  function replaceClipsWithoutHistory(next: TimelineClip[]) {
    clipsRef.current = next;
    setClips(next);
  }

  function restoreHistory(direction: "undo" | "redo") {
    const source = direction === "undo" ? historyRef.current.past : historyRef.current.future;
    const destination =
      direction === "undo" ? historyRef.current.future : historyRef.current.past;
    const snapshot = source.pop();
    if (!snapshot) return;
    destination.push(snapshotProject());
    if (destination === historyRef.current.past && destination.length > HISTORY_LIMIT) {
      destination.shift();
    }
    const restored = {
      clips: cloneClips(snapshot.clips),
      musicTrack: cloneMusicTrack(snapshot.musicTrack),
    };
    const hadMusic = Boolean(musicTrackRef.current);
    const hasMusic = Boolean(restored.musicTrack);
    const selectedId = activeClip?.id;
    const restoredSelection = selectedId
      ? restored.clips.findIndex((clip) => clip.id === selectedId)
      : -1;
    const nextIndex =
      restored.clips.length === 0
        ? 0
        : restoredSelection >= 0
          ? restoredSelection
          : Math.min(previewIndex, restored.clips.length - 1);
    pendingSeekRef.current = null;
    pendingPlayheadRef.current = null;
    setCropModeClipId(null);
    setCropDraft(null);
    setPlaying(false);
    setPreviewIndex(nextIndex);
    replaceClipsWithoutHistory(restored.clips);
    musicTrackRef.current = cloneMusicTrack(restored.musicTrack);
    setMusicTrack(cloneMusicTrack(restored.musicTrack));
    setSelectedMusicSegmentId(restored.musicTrack?.segments[0]?.id ?? null);
    if (hadMusic !== hasMusic) {
      setMusicSelected(hasMusic);
      setMediaTab(hasMusic ? "audio" : "video");
    }
    syncHistoryAvailability();
  }

  function beginEditTransaction() {
    editTransactionRef.current = {
      before: snapshotProject(),
      changed: false,
    };
  }

  function finishEditTransaction() {
    const transaction = editTransactionRef.current;
    editTransactionRef.current = null;
    if (transaction?.changed) saveUndoSnapshot(transaction.before);
  }

  useEffect(() => {
    function handleHistoryShortcut(event: KeyboardEvent) {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input:not([type='range']), textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      if (projectBusy || busy || recoveryPending || exportDialogOpen || cropMode) return;

      const commandKey = event.ctrlKey || event.metaKey;
      const code = event.code;
      const key = event.key.toLocaleLowerCase();
      const matchesLetter = (latin: string, russian: string) =>
        code === `Key${latin}` || key === russian;
      if (!commandKey && !event.altKey) {
        if (
          code === "Space" &&
          !event.repeat &&
          !(target instanceof HTMLElement && target.closest("button, [role='button']"))
        ) {
          event.preventDefault();
          togglePlayback();
        } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          const step = event.shiftKey ? 1 : 1 / 30;
          seekToTimeline(playhead + (event.key === "ArrowRight" ? step : -step));
        } else if (matchesLetter("S", "ы") && !event.shiftKey && (activeClip || musicSelected)) {
          event.preventDefault();
          splitAtPlayhead();
        } else if (code === "Delete" && (activeClip || musicSelected)) {
          event.preventDefault();
          if (musicSelected && musicTrackRef.current) removeSelectedMusicSegment();
          else removeClip(previewIndex);
        }
        return;
      }
      if (!commandKey) return;
      if (matchesLetter("S", "ы")) {
        event.preventDefault();
        void saveProject();
      } else if (matchesLetter("O", "щ")) {
        event.preventDefault();
        void openProject();
      } else if (matchesLetter("Z", "я") && event.shiftKey) {
        event.preventDefault();
        restoreHistory("redo");
      } else if (matchesLetter("Z", "я")) {
        event.preventDefault();
        restoreHistory("undo");
      } else if (matchesLetter("Y", "н")) {
        event.preventDefault();
        restoreHistory("redo");
      }
    }

    window.addEventListener("keydown", handleHistoryShortcut);
    return () => window.removeEventListener("keydown", handleHistoryShortcut);
  }, [
    historyAvailability,
    clips,
    activeClip?.id,
    previewIndex,
    playhead,
    playing,
    projectPath,
    projectBusy,
    busy,
    seekToTimeline,
    projectDirty,
    exportDialogOpen,
    cropMode,
    recoveryPending,
    musicSelected,
    selectedMusicSegmentId,
  ]);

  useEffect(() => {
    const stage = previewStageRef.current;
    if (!stage || !activeClip) {
      setCropImageFrame({ left: 0, top: 0, width: 0, height: 0 });
      return;
    }

    const updateCropImageFrame = () => {
      const bounds = stage.getBoundingClientRect();
      const sourceAspect = activeClip.width / activeClip.height;
      const targetAspect = previewCrop
        ? (activeClip.width * previewCrop.width) / (activeClip.height * previewCrop.height)
        : sourceAspect;
      const width =
        targetAspect > bounds.width / bounds.height
          ? bounds.width
          : bounds.height * targetAspect;
      const height = width / targetAspect;
      setCropImageFrame((previous) => {
        const next = {
          left: (bounds.width - width) / 2,
          top: (bounds.height - height) / 2,
          width,
          height,
        };
        return (
          Math.abs(previous.left - next.left) < 0.5 &&
          Math.abs(previous.top - next.top) < 0.5 &&
          Math.abs(previous.width - next.width) < 0.5 &&
          Math.abs(previous.height - next.height) < 0.5
        )
          ? previous
          : next;
      });
    };

    updateCropImageFrame();
    const observer = new ResizeObserver(updateCropImageFrame);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [
    activeClip?.id,
    activeClip?.width,
    activeClip?.height,
    activeClip?.crop,
    previewCrop,
  ]);

  useEffect(() => {
    const elapsedBeforeClip = timelineClipStart(clips, previewIndex);
    const pendingPlayhead = pendingPlayheadRef.current;
    setPlayhead(pendingPlayhead ?? elapsedBeforeClip);
    pendingPlayheadRef.current = null;
  }, [clips, previewIndex]);

  useEffect(() => {
    if (!activeClip || !videoRef.current) return;
    advancedClipId.current = null;
    const video = videoRef.current;
    const handleLoaded = () => {
      const pendingSeek = pendingSeekRef.current;
      if (pendingSeek && pendingSeek.clipId !== activeClip.id) {
        pendingSeekRef.current = null;
      }
      const sourceTime =
        pendingSeek?.clipId === activeClip.id ? pendingSeek.sourceTime : activeClip.sourceIn;
      video.currentTime = Math.min(
        Math.max(sourceTime, activeClip.sourceIn),
        Math.max(activeClip.sourceIn, activeClip.sourceOut - 0.001),
      );
      video.playbackRate = activeClip.speed;
      video.volume = clipAudioVolume(
        activeClip,
        Math.max(0, (video.currentTime - activeClip.sourceIn) / activeClip.speed),
      );
      if (pendingSeek?.clipId === activeClip.id) pendingSeekRef.current = null;
    };
    video.addEventListener("loadedmetadata", handleLoaded);
    if (video.readyState >= 1) handleLoaded();
    return () => video.removeEventListener("loadedmetadata", handleLoaded);
  }, [
    activeClip?.id,
    activeClip?.sourceIn,
    activeClip?.sourceOut,
  ]);

  useEffect(() => {
    const video = videoRef.current;
    if (activeClip && video) {
      video.playbackRate = activeClip.speed;
      video.volume = clipAudioVolume(
        activeClip,
        Math.max(0, (video.currentTime - activeClip.sourceIn) / activeClip.speed),
      );
    }
  }, [
    activeClip?.id,
    activeClip?.sourceIn,
    activeClip?.speed,
    activeClip?.volume,
    activeClip?.audioFadeIn,
    activeClip?.audioFadeOut,
  ]);

  useEffect(() => {
    const video = videoRef.current;
    if (!activeClip || !video) return;
    video.playbackRate = activeClip.speed;
    video.volume = clipAudioVolume(
      activeClip,
      Math.max(0, (video.currentTime - activeClip.sourceIn) / activeClip.speed),
    );
    if (playing) {
      void video.play().catch(() => {
        setPlaying(false);
        setErrorNotice("Не удалось воспроизвести это видео. Возможно, его кодек не поддерживается.");
      });
    } else {
      video.pause();
    }
  }, [activeClip?.id, playing]);

  useEffect(() => {
    const video = transitionVideoRef.current;
    if (!video || !activeTransition || !transitionIncomingClip) {
      video?.pause();
      return;
    }

    video.playbackRate = transitionIncomingClip.speed;
    if (Math.abs(video.currentTime - activeTransition.toSourceTime) > 0.12) {
      video.currentTime = activeTransition.toSourceTime;
    }
    video.volume =
      clipAudioVolume(
        transitionIncomingClip,
        Math.max(
          0,
          (activeTransition.toSourceTime - transitionIncomingClip.sourceIn) /
            transitionIncomingClip.speed,
        ),
      ) * incomingTransitionOpacity;
    if (playing) {
      void video.play().catch(() => {
        setPlaying(false);
        setErrorNotice("Не удалось воспроизвести переход. Проверьте кодек исходного видео.");
      });
    } else {
      video.pause();
    }
  }, [
    activeTransition?.toClipIndex,
    activeTransition?.toSourceTime,
    incomingTransitionOpacity,
    transitionIncomingClip?.id,
    transitionIncomingClip?.speed,
    playing,
  ]);

  useEffect(() => {
    const audio = audioRef.current;
    const track = musicTrack;
    if (!audio || !track || missingMediaPaths.has(track.path)) {
      audio?.pause();
      return;
    }

    const timelinePosition = Math.min(Math.max(0, playhead), totalDuration);
    const audibleDuration = Math.min(musicTrackDuration(track), totalDuration);
    let segmentStart = 0;
    let segmentAtPlayhead: MusicSegment | null = null;
    for (const segment of track.segments) {
      const segmentEnd = segmentStart + musicSegmentLength(segment);
      if (timelinePosition < segmentEnd) {
        segmentAtPlayhead = segment;
        break;
      }
      segmentStart = segmentEnd;
    }
    if (!segmentAtPlayhead) {
      audio.pause();
      return;
    }
    const sourceTime = Math.min(
      segmentAtPlayhead.inPoint + timelinePosition - segmentStart,
      segmentAtPlayhead.outPoint - 0.001,
    );
    const seekAudio = () => {
      if (Math.abs(audio.currentTime - sourceTime) > 0.25) {
        audio.currentTime = sourceTime;
      }
    };
    if (audio.readyState >= 1) seekAudio();
    else audio.addEventListener("loadedmetadata", seekAudio, { once: true });

    audio.volume = musicPlaybackVolume(track, timelinePosition, totalDuration);
    if (playing && timelinePosition < audibleDuration) {
      if (audio.paused) {
        void audio.play().catch(() => {
          setErrorNotice("Не удалось воспроизвести музыкальный файл в предпросмотре.");
        });
      }
    } else {
      audio.pause();
    }

    return () => audio.removeEventListener("loadedmetadata", seekAudio);
  }, [musicTrack, playhead, playing, totalDuration, missingMediaPaths]);

  async function importVideos(droppedPaths?: string[]) {
    if (!desktop) {
      setNotice("Чтобы добавить видео с компьютера, откройте Frame как приложение.");
      return;
    }
    if (projectBusy || busy || recoveryPending) return;
    setNotice("");
    try {
      const selected =
        droppedPaths ??
        (await open({
          title: "Выберите видео",
          multiple: true,
          directory: false,
          filters: [{ name: "Видеофайлы", extensions: ["mp4", "mov", "mkv", "webm", "avi"] }],
        }));
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      let added = 0;
      const failures = paths
        .filter((path) => !isSupportedVideoPath(path))
        .map((path) => `${path.split(/[\\/]/).pop()}: Поддерживаются MP4, MOV, MKV, WebM и AVI.`);
      const seenPaths = new Set(clipsRef.current.map((clip) => clip.path));
      const addedClips: TimelineClip[] = [];

      for (const path of paths.filter(isSupportedVideoPath)) {
        if (seenPaths.has(path)) continue;
        seenPaths.add(path);
        try {
          const info = await invoke<MediaInfo>("inspect_video", { path });
          const name = path.split(/[\\/]/).pop() || path;
          addedClips.push({
            id: `${path}:${Date.now()}:${Math.random()}`,
            path,
            name,
            duration: info.duration,
            sourceIn: 0,
            sourceOut: info.duration,
            speed: 1,
            width: info.width,
            height: info.height,
            frameRate: info.frameRate,
            hasAudio: info.hasAudio,
            crop: null,
            volume: 1,
            audioFadeIn: 0,
            audioFadeOut: 0,
          });
          added += 1;
        } catch (error) {
          failures.push(
            `${path.split(/[\\/]/).pop()}: ${localizedError(error, "Не удалось обработать этот видеофайл.")}`,
          );
        }
      }

      if (addedClips.length > 0) {
        setMediaTab("video");
        commitClips((current) => [...current, ...addedClips]);
      }

      if (failures.length > 0) {
        setErrorNotice(
          `${added ? `Добавлено видео: ${added}. ` : ""}${failures.join(" ")}`,
        );
      } else if (added === 0) {
        setNotice("Эти видео уже добавлены в монтаж.");
      }
    } catch {
      setErrorNotice("Не удалось открыть окно выбора видео.");
    }
  }

  async function importMusic() {
    if (!desktop) {
      setNotice("Чтобы добавить музыку с компьютера, откройте Frame как приложение.");
      return;
    }
    if (projectBusy || busy) return;
    if (musicTrackRef.current) {
      setNotice("В проекте уже есть музыка. Удалите текущую дорожку перед заменой.");
      return;
    }
    try {
      const selected = await open({
        title: "Выберите музыку",
        multiple: false,
        directory: false,
        filters: [
          { name: "Аудиофайлы", extensions: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"] },
        ],
      });
      if (!selected || Array.isArray(selected)) return;
      const info = await invoke<AudioInfo>("inspect_audio", { path: selected });
      const name = selected.split(/[\\/]/).pop() || selected;
      const segmentId = `music-segment:${Date.now()}:${Math.random()}`;
      setMediaTab("audio");
      commitMusicTrack({
        path: selected,
        name,
        duration: info.duration,
        segments: [{
          id: segmentId,
          inPoint: 0,
          outPoint: info.duration,
        }],
        volume: 0.35,
        fadeIn: Math.min(1, info.duration / 2),
        fadeOut: Math.min(2, info.duration / 2),
      });
      setSelectedMusicSegmentId(segmentId);
      setMusicSelected(true);
      setNotice("Музыкальная дорожка добавлена. Она начнётся с начала таймлайна.");
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось добавить музыкальный файл."));
    }
  }

  async function relinkVideo(clip: TimelineClip) {
    if (!desktop || projectBusy || busy) return;
    try {
      const selected = await open({
        title: `Найдите файл ${clip.name}`,
        multiple: false,
        directory: false,
        filters: [{ name: "Видеофайлы", extensions: ["mp4", "mov", "mkv", "webm", "avi"] }],
      });
      if (!selected || Array.isArray(selected)) return;
      const info = await invoke<MediaInfo>("inspect_video", { path: selected });
      if (clip.sourceOut > info.duration + 0.05) {
        setNotice("В выбранном видео недостаточно длительности для сохранённого фрагмента.");
        return;
      }
      const name = selected.split(/[\\/]/).pop() || selected;
      commitClips((current) =>
        current.map((item) =>
          item.id === clip.id
            ? {
                ...item,
                path: selected,
                name,
                duration: info.duration,
                sourceOut: Math.min(item.sourceOut, info.duration),
                width: info.width,
                height: info.height,
                frameRate: info.frameRate,
                hasAudio: info.hasAudio,
              }
            : item,
        ),
      );
      setNotice(`Исходник «${name}» подключён.`);
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось подключить выбранное видео."));
    }
  }

  async function relinkMusic(track: MusicTrack) {
    if (!desktop || projectBusy || busy) return;
    try {
      const selected = await open({
        title: `Найдите файл ${track.name}`,
        multiple: false,
        directory: false,
        filters: [
          { name: "Аудиофайлы", extensions: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"] },
        ],
      });
      if (!selected || Array.isArray(selected)) return;
      const info = await invoke<AudioInfo>("inspect_audio", { path: selected });
      if (track.segments.some((segment) => segment.outPoint > info.duration + 0.05)) {
        setNotice("В выбранной музыке недостаточно длительности для сохранённого фрагмента.");
        return;
      }
      commitMusicTrack({
        ...track,
        path: selected,
        name: selected.split(/[\\/]/).pop() || selected,
        duration: info.duration,
      });
      setNotice("Музыкальный исходник подключён.");
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось подключить выбранный аудиофайл."));
    }
  }

  function removeMusic() {
    if (!musicTrackRef.current) return;
    commitMusicTrack(null);
    setMusicSelected(false);
    setSelectedMusicSegmentId(null);
    setNotice("Музыкальная дорожка удалена.");
  }

  function removeSelectedMusicSegment() {
    const current = musicTrackRef.current;
    const segmentId = selectedMusicSegmentId ?? current?.segments[0]?.id;
    if (!current || !segmentId) return;
    const index = current.segments.findIndex((segment) => segment.id === segmentId);
    if (index < 0) return;
    const next = removeMusicSegment(current, segmentId);
    commitMusicTrack(next);
    if (!next) {
      setMusicSelected(false);
      setSelectedMusicSegmentId(null);
      setNotice("Аудиофрагмент удалён. Музыкальная дорожка пуста.");
      return;
    }
    setSelectedMusicSegmentId(next.segments[Math.min(index, next.segments.length - 1)].id);
    setNotice("Аудиофрагмент удалён.");
  }

  function selectMusicSegment(segmentId: string) {
    videoRef.current?.pause();
    audioRef.current?.pause();
    setPlaying(false);
    setMediaTab("audio");
    setMusicSelected(true);
    setSelectedMusicSegmentId(segmentId);
  }

  function selectClip(index: number) {
    setMediaTab("video");
    setMusicSelected(false);
    setCropModeClipId(null);
    setCropDraft(null);
    if (index === previewIndex) {
      setPlaying(false);
      return;
    }
    pendingSeekRef.current = null;
    pendingPlayheadRef.current = null;
    setPreviewIndex(index);
    setPlaying(false);
  }

  function restoreRecovery() {
    if (!recoveryDraft) return;
    try {
      const restored = parseProjectDocument(recoveryDraft.contents);
      videoRef.current?.pause();
      setPlaying(false);
      setCropModeClipId(null);
      setCropDraft(null);
      pendingSeekRef.current = null;
      pendingPlayheadRef.current = null;
      historyRef.current = { past: [], future: [] };
      editTransactionRef.current = null;
      clipsRef.current = restored.clips;
      musicTrackRef.current = restored.musicTrack;
      setClips(restored.clips);
      setMusicTrack(restored.musicTrack);
      setSelectedMusicSegmentId(restored.musicTrack?.segments[0]?.id ?? null);
      setMusicSelected(Boolean(restored.musicTrack));
      setMediaTab(restored.musicTrack ? "audio" : "video");
      setProjectName(
        restored.name ?? projectNameFromPath(recoveryDraft.projectPath ?? ""),
      );
      setPreviewIndex(0);
      setPlayhead(0);
      setProjectPath(recoveryDraft.projectPath);
      savedProjectContentRef.current = serializeProject([], null, "Проект без названия");
      setRecoveryDraft(null);
      setRecoveryPending(false);
      syncHistoryAvailability();
      setNotice("Черновик восстановлен. Сохраните проект, чтобы записать изменения в файл.");
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось восстановить черновик."));
    }
  }

  async function discardRecovery() {
    if (!desktop) return;
    try {
      recoveryRevisionRef.current += 1;
      await invoke("clear_recovery");
      setRecoveryDraft(null);
      setRecoveryPending(false);
      setNotice("");
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось удалить черновик восстановления."));
    }
  }

  async function saveProject() {
    if (!desktop || projectBusy || recoveryPending) return;
    try {
      let path = projectPath;
      if (!path) {
        path =
          (await save({
            title: "Сохранить проект",
            defaultPath: projectFilename(projectName),
            filters: [{ name: "Проект Frame", extensions: ["frame"] }],
          })) ?? null;
      }
      if (!path) return;

      setProjectBusy(true);
      setNotice("");
      const contents = serializeProject(clipsRef.current, musicTrackRef.current, projectName);
      await invoke("save_project", { path, contents });
      savedProjectContentRef.current = contents;
      setProjectPath(path);
      recoveryRevisionRef.current += 1;
      try {
        await invoke("clear_recovery");
        setRecoveryDraft(null);
        setRecoveryPending(false);
        setNotice("Проект сохранён.");
      } catch {
        setErrorNotice("Проект сохранён, но черновик восстановления удалить не удалось.");
      }
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось сохранить проект."));
    } finally {
      setProjectBusy(false);
    }
  }

  async function openProject() {
    if (!desktop || projectBusy || recoveryPending) return;
    if (
      projectDirty &&
      !window.confirm(
        "В проекте есть несохранённые изменения. Открыть другой проект без сохранения?",
      )
    ) {
      return;
    }
    try {
      const selected = await open({
        title: "Открыть проект",
        multiple: false,
        directory: false,
        filters: [{ name: "Проект Frame", extensions: ["frame"] }],
      });
      if (!selected || Array.isArray(selected)) return;

      setProjectBusy(true);
      setNotice("");
      const contents = await invoke<string>("load_project", { path: selected });
      const loadedProject = parseProjectDocument(contents);
      const loadedName = loadedProject.name ?? projectNameFromPath(selected);
      videoRef.current?.pause();
      setPlaying(false);
      setCropModeClipId(null);
      setCropDraft(null);
      pendingSeekRef.current = null;
      pendingPlayheadRef.current = null;
      historyRef.current = { past: [], future: [] };
      editTransactionRef.current = null;
      clipsRef.current = loadedProject.clips;
      musicTrackRef.current = loadedProject.musicTrack;
      setClips(loadedProject.clips);
      setMusicTrack(loadedProject.musicTrack);
      setProjectName(loadedName);
      setSelectedMusicSegmentId(loadedProject.musicTrack?.segments[0]?.id ?? null);
      setMusicSelected(Boolean(loadedProject.musicTrack));
      setMediaTab(loadedProject.musicTrack ? "audio" : "video");
      setPreviewIndex(0);
      setPlayhead(0);
      syncHistoryAvailability();
      savedProjectContentRef.current = serializeProject(
        loadedProject.clips,
        loadedProject.musicTrack,
        loadedName,
      );
      setProjectPath(selected);
      recoveryRevisionRef.current += 1;
      try {
        await invoke("clear_recovery");
        setRecoveryDraft(null);
        setRecoveryPending(false);
        setNotice("Проект открыт. Проверьте расположение его исходных файлов.");
      } catch {
        setErrorNotice("Проект открыт, но старый черновик восстановления удалить не удалось.");
      }
    } catch (error) {
      setErrorNotice(localizedError(error, "Не удалось открыть проект."));
    } finally {
      setProjectBusy(false);
    }
  }

  function beginProjectRename() {
    setProjectNameDraft(projectName);
    setEditingProjectName(true);
  }

  function finishProjectRename() {
    const nextName = projectNameDraft.trim();
    if (!nextName) {
      setProjectNameDraft(projectName);
      setEditingProjectName(false);
      setErrorNotice("Название проекта не может быть пустым.");
      return;
    }
    setProjectName(nextName);
    setEditingProjectName(false);
    setNotice("");
  }

  function updateClip(
    id: string,
    change: Partial<
      Pick<
        TimelineClip,
        | "sourceIn"
        | "sourceOut"
        | "speed"
        | "crop"
        | "volume"
        | "audioFadeIn"
        | "audioFadeOut"
      >
    >,
  ) {
    const currentClips = clipsRef.current;
    const clipIndex = currentClips.findIndex((clip) => clip.id === id);
    if (clipIndex < 0) return;
    const currentClip = currentClips[clipIndex];
    const updatedClip = {
      ...currentClip,
      ...change,
      sourceOut: Math.min(change.sourceOut ?? currentClip.sourceOut, currentClip.duration),
    };
    const hasTransition =
      (currentClip.transitionIn !== undefined && currentClip.transitionIn !== "none") ||
      (currentClips[clipIndex + 1]?.transitionIn !== undefined &&
        currentClips[clipIndex + 1]?.transitionIn !== "none");
    if (change.speed !== undefined && hasTransition) {
      const maximumSpeed = Math.min(
        2,
        (currentClip.sourceOut - currentClip.sourceIn) / CLIP_TRANSITION_DURATION,
      );
      updatedClip.speed = Math.min(updatedClip.speed, maximumSpeed);
    }
    const updatedLength = clipLength(updatedClip);
    updatedClip.audioFadeIn = Math.min(updatedClip.audioFadeIn, updatedLength);
    updatedClip.audioFadeOut = Math.min(updatedClip.audioFadeOut, updatedLength);

    if (activeClip?.id === id) {
      const video = videoRef.current;
      video?.pause();
      setPlaying(false);
      const currentTime =
        video && Number.isFinite(video.currentTime) ? video.currentTime : updatedClip.sourceIn;
      const sourceTime = Math.min(
        Math.max(currentTime, updatedClip.sourceIn),
        Math.max(updatedClip.sourceIn, updatedClip.sourceOut - 0.001),
      );
      pendingSeekRef.current = { clipId: id, sourceTime };
      const targetPlayhead =
        timelineClipStart(currentClips, clipIndex) +
        (sourceTime - updatedClip.sourceIn) / updatedClip.speed;
      pendingPlayheadRef.current = targetPlayhead;
      setPlayhead(targetPlayhead);
      if (video) {
        video.playbackRate = updatedClip.speed;
        video.volume = clipAudioVolume(
          updatedClip,
          (sourceTime - updatedClip.sourceIn) / updatedClip.speed,
        );
      }
    }

    commitClips((current) =>
      current.map((clip) => (clip.id === id ? updatedClip : clip)),
    );
  }

  function updateClipVolume(id: string, volume: number) {
    const boundedVolume = Math.min(1, Math.max(0, volume));
    const currentClip = clipsRef.current.find((clip) => clip.id === id);
    if (!currentClip || currentClip.volume === boundedVolume) return;
    if (activeClip?.id === id && videoRef.current) {
      videoRef.current.volume = clipAudioVolume(
        { ...currentClip, volume: boundedVolume },
        Math.max(0, (videoRef.current.currentTime - currentClip.sourceIn) / currentClip.speed),
      );
    }
    commitClips((current) =>
      current.map((clip) => (clip.id === id ? { ...clip, volume: boundedVolume } : clip)),
    );
  }

  function updateClipAudioFade(
    id: string,
    change: Partial<Pick<TimelineClip, "audioFadeIn" | "audioFadeOut">>,
  ) {
    const currentClip = clipsRef.current.find((clip) => clip.id === id);
    if (!currentClip) return;
    const duration = clipLength(currentClip);
    const updatedClip = {
      ...currentClip,
      ...change,
      audioFadeIn: Math.min(change.audioFadeIn ?? currentClip.audioFadeIn, duration),
      audioFadeOut: Math.min(change.audioFadeOut ?? currentClip.audioFadeOut, duration),
    };
    if (
      updatedClip.audioFadeIn === currentClip.audioFadeIn &&
      updatedClip.audioFadeOut === currentClip.audioFadeOut
    ) {
      return;
    }
    if (activeClip?.id === id && videoRef.current) {
      videoRef.current.volume = clipAudioVolume(
        updatedClip,
        Math.max(0, (videoRef.current.currentTime - currentClip.sourceIn) / currentClip.speed),
      );
    }
    commitClips((current) =>
      current.map((clip) => (clip.id === id ? updatedClip : clip)),
    );
  }

  function updateClipTrim(
    id: string,
    edge: "start" | "end",
    value: number,
  ) {
    const clip = clipsRef.current.find((item) => item.id === id);
    if (!clip) return;
    const clipIndex = clipsRef.current.findIndex((item) => item.id === id);
    const hasTransition =
      (clip.transitionIn !== undefined && clip.transitionIn !== "none") ||
      (clipsRef.current[clipIndex + 1]?.transitionIn !== undefined &&
        clipsRef.current[clipIndex + 1]?.transitionIn !== "none");
    const minimumSourceDuration = Math.min(
      clip.duration,
      (hasTransition ? CLIP_TRANSITION_DURATION : 0.1) * clip.speed,
    );
    const trim = clampClipTrim(clip, edge, value, minimumSourceDuration);
    if (trim.sourceIn === clip.sourceIn && trim.sourceOut === clip.sourceOut) return;
    updateClip(id, trim);
  }

  function updateClipTransition(boundaryIndex: number, transition: ClipTransition) {
    const currentClips = clipsRef.current;
    if (boundaryIndex <= 0 || boundaryIndex >= currentClips.length) return;
    if ((currentClips[boundaryIndex].transitionIn ?? "none") === transition) return;
    const nextClips = currentClips.map((clip, index) =>
      index === boundaryIndex ? { ...clip, transitionIn: transition } : clip,
    );
    const video = videoRef.current;
    video?.pause();
    setPlaying(false);
    if (activeClip) {
      const sourceTime =
        video && Number.isFinite(video.currentTime)
          ? video.currentTime
          : activeClip.sourceIn;
      const targetPlayhead =
        timelineClipStart(nextClips, previewIndex) +
        Math.max(0, sourceTime - activeClip.sourceIn) / activeClip.speed;
      pendingPlayheadRef.current = targetPlayhead;
      setPlayhead(targetPlayhead);
    }
    setSnapGuide(null);
    commitClips(nextClips);
  }

  function updateMusicTrack(change: Partial<Pick<MusicTrack, "volume" | "fadeIn" | "fadeOut">>) {
    const current = musicTrackRef.current;
    if (!current) return;
    const next = { ...current, ...change };
    if (validateMusicTrack(next)) return;
    commitMusicTrack(next);
  }

  function updateMusicTrim(segmentId: string, edge: MusicTrimEdge, sourceTime: number) {
    const current = musicTrackRef.current;
    if (!current) return;
    commitMusicTrack(trimMusicSegment(current, segmentId, edge, sourceTime));
  }

  function fitTimelineToView() {
    const scroll = timelineScrollRef.current;
    if (!scroll || totalDuration <= 0 || projectBusy || busy) return;

    const musicSegmentDurations = displayedMusicSegments.map(({ duration }) => duration);
    const availableWidth = scroll.clientWidth;
    const minimumScale = 10;
    const maximumScale = 120;
    let fittedScale = minimumScale;

    if (
      timelineContentWidthAtScale(clips, musicSegmentDurations, maximumScale) <=
      availableWidth
    ) {
      fittedScale = maximumScale;
    } else if (
      timelineContentWidthAtScale(clips, musicSegmentDurations, minimumScale) <=
      availableWidth
    ) {
      let low = minimumScale;
      let high = maximumScale;
      for (let iteration = 0; iteration < 16; iteration += 1) {
        const candidate = (low + high) / 2;
        if (
          timelineContentWidthAtScale(clips, musicSegmentDurations, candidate) <=
          availableWidth
        ) {
          fittedScale = candidate;
          low = candidate;
        } else {
          high = candidate;
        }
      }
    }

    setTimelineScale(Math.max(minimumScale, Math.floor(fittedScale / 5) * 5));
    scroll.scrollTo({ left: 0, behavior: "smooth" });
  }

  function seekToTimeline(position: number) {
    if (projectBusy || busy) return;
    const location = locateTimelinePosition(clips, position);
    if (!location) return;

    const targetClip = clips[location.clipIndex];
    if (location.clipIndex !== previewIndex) {
      setCropModeClipId(null);
      setCropDraft(null);
    }
    const video = videoRef.current;
    video?.pause();
    setPlaying(false);
    advancedClipId.current = null;
    pendingSeekRef.current = { clipId: targetClip.id, sourceTime: location.sourceTime };

    if (location.clipIndex !== previewIndex) {
      pendingPlayheadRef.current = location.timelineTime;
      setPreviewIndex(location.clipIndex);
    } else {
      pendingPlayheadRef.current = null;
      setPlayhead(location.timelineTime);
      if (video && video.readyState >= 1) {
        video.currentTime = location.sourceTime;
        pendingSeekRef.current = null;
      }
    }
  }

  useEffect(() => {
    if (!desktop) return;

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        if (payload.type === "enter") {
          setFileDragActive(
            !projectBusy &&
              !busy &&
              !recoveryPending &&
              payload.paths.some(isSupportedVideoPath),
          );
        } else if (payload.type === "leave") {
          setFileDragActive(false);
        } else if (payload.type === "drop") {
          setFileDragActive(false);
          if (projectBusy || busy || recoveryPending) {
            setNotice("Дождитесь завершения текущей операции, чтобы добавить видео.");
            return;
          }
          if (!payload.paths.some(isSupportedVideoPath)) {
            setErrorNotice("Поддерживаются MP4, MOV, MKV, WebM и AVI.");
            return;
          }
          void importVideos(payload.paths);
        }
      })
      .then((stopListening) => {
        if (cancelled) stopListening();
        else unlisten = stopListening;
      })
      .catch((error: unknown) => {
        setErrorNotice(localizedError(error, "Не удалось включить перетаскивание видео."));
      });

    return () => {
      cancelled = true;
      setFileDragActive(false);
      unlisten?.();
    };
  }, [desktop, projectBusy, busy, recoveryPending, setErrorNotice, setNotice]);

  function timelineContentX(clientX: number): number {
    const scroll = timelineScrollRef.current;
    return scroll
      ? clientX - scroll.getBoundingClientRect().left + scroll.scrollLeft
      : clientX;
  }

  function nearestTimelineSnapPoint(
    pointerX: number,
    excludedOwner?: string,
    includePlayhead = false,
  ): TimelineSnapPoint | null {
    const candidates = excludedOwner
      ? timelineSnapPoints.filter((point) => point.owner !== excludedOwner)
      : timelineSnapPoints;
    const points = includePlayhead
      ? [...candidates, { time: playhead, x: playheadLeft, owner: "playhead" }]
      : candidates;
    let nearest: TimelineSnapPoint | null = null;
    let nearestDistance = TIMELINE_SNAP_TOLERANCE_PX + 1;
    for (const point of points) {
      const distance = Math.abs(point.x - pointerX);
      if (distance <= TIMELINE_SNAP_TOLERANCE_PX && distance < nearestDistance) {
        nearest = point;
        nearestDistance = distance;
      }
    }
    return nearest;
  }

  function timelinePositionAtX(contentX: number): number | null {
    if (timelineSegments.length === 0) return null;
    let nearestSegment = timelineSegments[0];
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const segment of timelineSegments) {
      const distance =
        contentX < segment.left
          ? segment.left - contentX
          : contentX > segment.left + segment.width
            ? contentX - segment.left - segment.width
            : 0;
      if (distance < nearestDistance) {
        nearestSegment = segment;
        nearestDistance = distance;
      }
    }
    const clip = clips[nearestSegment.index];
    const fraction = Math.min(
      1,
      Math.max(0, (contentX - nearestSegment.left) / nearestSegment.width),
    );
    return nearestSegment.startTime + fraction * clipLength(clip);
  }

  function seekFromTimelinePointer(clientX: number) {
    const contentX = timelineContentX(clientX);
    const position = timelinePositionAtX(contentX);
    if (position === null) return;
    const snap = nearestTimelineSnapPoint(contentX);
    setSnapGuide(snap ? { x: snap.x, time: snap.time } : null);
    seekToTimeline(snap?.time ?? position);
  }

  function beginTimelineScrub(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    timelineScrubbingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    seekFromTimelinePointer(event.clientX);
  }

  function continueTimelineScrub(event: ReactPointerEvent<HTMLDivElement>) {
    if (timelineScrubbingRef.current) {
      seekFromTimelinePointer(event.clientX);
    }
  }

  function endTimelineScrub() {
    timelineScrubbingRef.current = false;
    setSnapGuide(null);
  }

  function beginTrimDrag(
    event: ReactPointerEvent<HTMLButtonElement>,
    clip: TimelineClip,
    edge: "start" | "end",
  ) {
    if (busy || projectBusy) return;
    event.preventDefault();
    event.stopPropagation();
    setSnapGuide(null);
    const card = event.currentTarget.parentElement;
    const width = card?.getBoundingClientRect().width ?? 0;
    if (width <= 0) return;

    videoRef.current?.pause();
    setPlaying(false);
    trimDragRef.current = {
      clipId: clip.id,
      edge,
      startX: event.clientX,
      initialSourceIn: clip.sourceIn,
      initialSourceOut: clip.sourceOut,
      secondsPerPixel: clipLength(clip) / width,
    };
    beginEditTransaction();
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function continueTrimDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = trimDragRef.current;
    if (!drag) return;
    const clip = clips.find((item) => item.id === drag.clipId);
    if (!clip) return;

    const clipIndex = clips.findIndex((item) => item.id === drag.clipId);
    if (clipIndex < 0) return;
    const hasTransition =
      (clip.transitionIn !== undefined && clip.transitionIn !== "none") ||
      clips[clipIndex + 1]?.transitionIn !== undefined &&
        clips[clipIndex + 1]?.transitionIn !== "none";
    const minimumSourceLength =
      (hasTransition ? CLIP_TRANSITION_DURATION : 0.1) * clip.speed;
    const clipStart = timelineClipStart(clips, clipIndex);
    const initialTimelineLength =
      (drag.initialSourceOut - drag.initialSourceIn) / clip.speed;
    const pointerX = timelineContentX(event.clientX);
    const snap = nearestTimelineSnapPoint(pointerX, clip.id, true);
    setSnapGuide(snap ? { x: snap.x, time: snap.time } : null);
    const deltaTimeline = (event.clientX - drag.startX) * drag.secondsPerPixel;
    if (drag.edge === "start") {
      const sourceIn = snap
        ? drag.initialSourceIn + (snap.time - clipStart) * clip.speed
        : drag.initialSourceIn + deltaTimeline * clip.speed;
      updateClip(drag.clipId, {
        sourceIn: Math.min(
          drag.initialSourceOut - minimumSourceLength,
          Math.max(0, sourceIn),
        ),
      });
    } else {
      const sourceOut = snap
        ? drag.initialSourceOut +
          (snap.time - clipStart - initialTimelineLength) * clip.speed
        : drag.initialSourceOut + deltaTimeline * clip.speed;
      updateClip(drag.clipId, {
        sourceOut: Math.max(
          drag.initialSourceIn + minimumSourceLength,
          Math.min(clip.duration, sourceOut),
        ),
      });
    }
  }

  function endTrimDrag() {
    trimDragRef.current = null;
    setSnapGuide(null);
    finishEditTransaction();
  }

  function beginMusicTrimDrag(
    event: ReactPointerEvent<HTMLButtonElement>,
    segment: MusicSegment,
    edge: MusicTrimEdge,
  ) {
    if (busy || projectBusy || recoveryPending) return;
    event.preventDefault();
    event.stopPropagation();
    setSnapGuide(null);
    const width = event.currentTarget.parentElement?.getBoundingClientRect().width ?? 0;
    if (width <= 0) return;

    videoRef.current?.pause();
    audioRef.current?.pause();
    setPlaying(false);
    setMediaTab("audio");
    setMusicSelected(true);
    setSelectedMusicSegmentId(segment.id);
    const displayedDuration =
      displayedMusicSegments.find((item) => item.segment.id === segment.id)?.duration ?? 0;
    if (displayedDuration <= 0) return;
    musicTrimDragRef.current = {
      segmentId: segment.id,
      edge,
      startX: event.clientX,
      initialSegment: { ...segment },
      secondsPerPixel: displayedDuration / width,
    };
    beginEditTransaction();
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function continueMusicTrimDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = musicTrimDragRef.current;
    if (!drag) return;
    const delta = (event.clientX - drag.startX) * drag.secondsPerPixel;
    const currentDisplayedSegment = displayedMusicSegments.find(
      (item) => item.segment.id === drag.segmentId,
    );
    const owner = `music:${drag.segmentId}`;
    const pointerX = timelineContentX(event.clientX);
    const snap = nearestTimelineSnapPoint(pointerX, owner, true);
    setSnapGuide(snap ? { x: snap.x, time: snap.time } : null);
    let sourceTime =
      drag.edge === "start"
        ? drag.initialSegment.inPoint + delta
        : drag.initialSegment.outPoint + delta;
    if (snap && currentDisplayedSegment) {
      sourceTime =
        drag.edge === "start"
          ? drag.initialSegment.inPoint +
            (snap.time - currentDisplayedSegment.start)
          : drag.initialSegment.outPoint +
            (snap.time -
              currentDisplayedSegment.start -
              currentDisplayedSegment.duration);
    }
    updateMusicTrim(drag.segmentId, drag.edge, sourceTime);
  }

  function endMusicTrimDrag() {
    musicTrimDragRef.current = null;
    setSnapGuide(null);
    finishEditTransaction();
  }

  function startCrop() {
    if (!activeClip || cropMode) return;
    videoRef.current?.pause();
    setPlaying(false);
    setCropModeClipId(activeClip.id);
    setCropDraft(activeClip.crop ? { ...activeClip.crop } : { ...FULL_CROP });
    setCropAspect("free");
    setNotice("Перетяните рамку на предпросмотре, затем нажмите «Применить».");
  }

  function cancelCrop() {
    cropDragRef.current = null;
    setCropModeClipId(null);
    setCropDraft(null);
    setNotice("");
  }

  function chooseCropAspect(preset: CropAspectPreset) {
    setCropAspect(preset);
    if (!activeClip || preset === "free") return;
    const aspect =
      preset === "original"
        ? activeClip.width / activeClip.height
        : preset.split(":").map(Number).reduce((width, height) => width / height);
    setCropDraft(cropRectForAspect(activeClip.width, activeClip.height, aspect));
  }

  function applyCrop() {
    if (!activeClip || cropModeClipId !== activeClip.id || !cropDraft) return;
    if (!isValidCropRect(cropDraft)) {
      setNotice("Выберите область кадрирования внутри видео.");
      return;
    }

    const isFullFrame =
      cropDraft.x <= 0.000001 &&
      cropDraft.y <= 0.000001 &&
      cropDraft.width >= 0.999999 &&
      cropDraft.height >= 0.999999;
    updateClip(activeClip.id, { crop: isFullFrame ? null : { ...cropDraft } });
    setCropModeClipId(null);
    setCropDraft(null);
    setNotice(isFullFrame ? "Кадрирование сброшено." : "Кадрирование применено.");
  }

  function beginCropDrag(event: ReactPointerEvent<HTMLElement>, handle: CropHandle) {
    if (!cropDraft || event.button !== 0 || cropImageFrame.width <= 0 || cropImageFrame.height <= 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    cropDragRef.current = {
      handle,
      startX: event.clientX,
      startY: event.clientY,
      frameWidth: cropImageFrame.width,
      frameHeight: cropImageFrame.height,
      initial: { ...cropDraft },
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function continueCropDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = cropDragRef.current;
    if (!drag) return;
    const dx = (event.clientX - drag.startX) / drag.frameWidth;
    const dy = (event.clientY - drag.startY) / drag.frameHeight;
    const minSize = 0.03;
    let { x, y, width, height } = drag.initial;

    if (drag.handle === "move") {
      x = Math.min(1 - width, Math.max(0, drag.initial.x + dx));
      y = Math.min(1 - height, Math.max(0, drag.initial.y + dy));
    } else {
      if (drag.handle.includes("w")) {
        x = Math.min(drag.initial.x + drag.initial.width - minSize, Math.max(0, drag.initial.x + dx));
        width = drag.initial.x + drag.initial.width - x;
      } else if (drag.handle.includes("e")) {
        width = Math.min(1 - drag.initial.x, Math.max(minSize, drag.initial.width + dx));
      }

      if (drag.handle.includes("n")) {
        y = Math.min(drag.initial.y + drag.initial.height - minSize, Math.max(0, drag.initial.y + dy));
        height = drag.initial.y + drag.initial.height - y;
      } else if (drag.handle.includes("s")) {
        height = Math.min(1 - drag.initial.y, Math.max(minSize, drag.initial.height + dy));
      }
    }

    setCropAspect("free");
    setCropDraft({ x, y, width, height });
  }

  function endCropDrag() {
    cropDragRef.current = null;
  }

  function reorderClip(sourceId: string, targetIndex: number) {
    if (busy || projectBusy) return;
    const currentClips = clipsRef.current;
    const sourceIndex = currentClips.findIndex((clip) => clip.id === sourceId);
    if (sourceIndex < 0 || sourceIndex === targetIndex) return;

    const reordered = [...currentClips];
    const [moved] = reordered.splice(sourceIndex, 1);
    reordered.splice(targetIndex, 0, moved);
    const normalized = normalizeClipTransitions(reordered);
    const selectedId = activeClip?.id;
    commitClips(normalized);
    if (selectedId) {
      setPreviewIndex(normalized.findIndex((clip) => clip.id === selectedId));
    }
    setPlaying(false);
  }

  function getEditPosition(): number | null {
    const video = videoRef.current;
    if (!activeClip || !video || !Number.isFinite(video.currentTime)) {
      setNotice("Выберите клип и запустите предпросмотр до нужного кадра.");
      return null;
    }

    video.pause();
    setPlaying(false);
    return video.currentTime;
  }

  function trimAtPlayhead(edge: "start" | "end") {
    if (!activeClip) return;
    const position = getEditPosition();
    if (position === null) return;
    if (
      position <= activeClip.sourceIn + minimumTrimDuration ||
      position >= activeClip.sourceOut - minimumTrimDuration
    ) {
      setNotice(
        `Переместите предпросмотр внутрь текущего фрагмента, чтобы задать ${edge === "start" ? "начало" : "конец"}.`,
      );
      return;
    }

    updateClip(activeClip.id, edge === "start" ? { sourceIn: position } : { sourceOut: position });
    setNotice(
      `${edge === "start" ? "Удалён фрагмент слева" : "Удалён фрагмент справа"}. Новая граница: ${formatTime(position)}.`,
    );
  }

  function splitAtPlayhead() {
    if (musicSelected && musicTrackRef.current) {
      splitMusicAtPlayhead();
      return;
    }
    splitVideoAtPlayhead();
  }

  function splitVideoAtPlayhead() {
    if (!activeClip) return;
    const position = getEditPosition();
    if (position === null) return;
    const splitClips = splitClipAt(
      activeClip,
      position,
      `${activeClip.id}:split:${Date.now()}:${Math.random()}`,
    );
    if (!splitClips) {
      setNotice("Переместите предпросмотр внутрь фрагмента, чтобы разрезать клип.");
      return;
    }

    const currentClips = clipsRef.current;
    const clipIndex = currentClips.findIndex((clip) => clip.id === activeClip.id);
    if (clipIndex < 0) return;
    const nextClips = normalizeClipTransitions([
      ...currentClips.slice(0, clipIndex),
      ...splitClips,
      ...currentClips.slice(clipIndex + 1),
    ]);
    const splitValidation = validateTimeline(nextClips);
    if (splitValidation) {
      setNotice(splitValidation);
      return;
    }

    const elapsedBeforeClip = timelineClipStart(nextClips, clipIndex);
    const timelinePosition =
      elapsedBeforeClip + (position - activeClip.sourceIn) / activeClip.speed;
    pendingSeekRef.current = { clipId: activeClip.id, sourceTime: position };
    pendingPlayheadRef.current = timelinePosition;
    setPlayhead(timelinePosition);
    commitClips(nextClips);
    setNotice(`Клип разрезан на отметке ${formatTime(position)}.`);
  }

  function splitMusicAtPlayhead() {
    const current = musicTrackRef.current;
    if (!current) return;
    let elapsed = 0;
    for (const segment of current.segments) {
      const duration = musicSegmentLength(segment);
      if (playhead > elapsed + 0.1 && playhead < elapsed + duration - 0.1) {
        const sourceTime = segment.inPoint + playhead - elapsed;
        const secondId = `music-segment:${Date.now()}:${Math.random()}`;
        const next = splitMusicSegmentAt(current, segment.id, sourceTime, secondId);
        if (!next) break;
        commitMusicTrack(next);
        setSelectedMusicSegmentId(secondId);
        setNotice(`Аудио разрезано на отметке ${formatTime(playhead)}.`);
        return;
      }
      elapsed += duration;
    }
    setNotice("Переместите курсор внутрь аудиофрагмента, чтобы разделить его.");
  }

  function removeClip(index: number) {
    const currentClips = clipsRef.current;
    if (index < 0 || index >= currentClips.length) return;
    const nextClips = normalizeClipTransitions(
      currentClips.filter((_, clipIndex) => clipIndex !== index),
    );
    pendingSeekRef.current = null;
    pendingPlayheadRef.current = null;
    if (currentClips[index].id === cropModeClipId) {
      setCropModeClipId(null);
      setCropDraft(null);
    }
    commitClips(nextClips);
    setPreviewIndex((current) => {
      if (current > index) return current - 1;
      if (current === index) return Math.max(0, Math.min(index, nextClips.length - 1));
      return current;
    });
    setPlaying(false);
  }

  async function exportMp4() {
    if (!desktop) {
      setNotice("Экспорт MP4 доступен в приложении Frame.");
      return;
    }
    const validation = validateTimeline(clips) ?? musicError;
    if (validation) {
      setErrorNotice(validation);
      return;
    }

    let stopListening: (() => void) | undefined;
    try {
      const outputPath = await save({
        title: "Сохранить видео",
        defaultPath: "Без названия.mp4",
        filters: [{ name: "Видео MP4", extensions: ["mp4"] }],
      });
      if (!outputPath) return;
      setExportOutputPath(outputPath);
      setExportDialogPhase("rendering");
      setExportError("");
      cancelExportRequestedRef.current = false;
      stopListening = await listen<ExportProgress>("export-progress", (event) => {
        setProgress(event.payload);
      });
      setBusy(true);
      setNotice("");
      setProgress({ percent: 0, message: "Подготовка видео" });
      const result = await invoke<ExportResult>("export_video", {
        clips: clips.map<ExportClip>((clip) => ({
          path: clip.path,
          sourceIn: clip.sourceIn,
          sourceOut: clip.sourceOut,
          transitionIn: clip.transitionIn ?? "none",
          speed: clip.speed,
          crop: clip.crop,
          volume: clip.volume,
          audioFadeIn: clip.audioFadeIn,
          audioFadeOut: clip.audioFadeOut,
        })),
        music: musicTrack
          ? {
              path: musicTrack.path,
              segments: musicTrack.segments.map(({ inPoint, outPoint }) => ({
                inPoint,
                outPoint,
              })),
              volume: musicTrack.volume,
              fadeIn: musicTrack.fadeIn,
              fadeOut: musicTrack.fadeOut,
            } satisfies ExportMusic
          : null,
        outputPath,
        options: exportOptions,
      });
      setProgress({ percent: 100, message: "Экспорт завершён" });
      setExportDialogPhase("complete");
      setNotice(
        result.sizeBytes === null
          ? `${result.sizeError ?? "Видео сохранено, но размер определить не удалось."} ${outputPath}`
          : `Видео сохранено · ${formatFileSize(result.sizeBytes)}: ${outputPath}`,
      );
    } catch (error) {
      const message = localizedError(
        error,
        "Не удалось выполнить экспорт. Проверьте путь сохранения.",
      );
      setExportError(message);
      setExportDialogPhase(cancelExportRequestedRef.current ? "cancelled" : "failed");
      setErrorNotice(message);
    } finally {
      stopListening?.();
      setBusy(false);
    }
  }

  function openExportDialog() {
    if (!desktop) {
      setNotice("Экспорт MP4 доступен в приложении Frame.");
      return;
    }
    const validation = validateTimeline(clips) ?? musicError;
    if (validation) {
      setErrorNotice(validation);
      return;
    }
    setNotice("");
    setExportDialogPhase("settings");
    setExportOutputPath(null);
    setExportError("");
    setProgress(null);
    cancelExportRequestedRef.current = false;
    setExportDialogOpen(true);
  }

  async function cancelExport() {
    try {
      cancelExportRequestedRef.current = true;
      await invoke("cancel_export");
    } catch {
      cancelExportRequestedRef.current = false;
      const message = "Не удалось отменить экспорт.";
      setExportError(message);
      setExportDialogPhase("failed");
      setErrorNotice(message);
    }
  }

  async function openExportFolder() {
    if (!exportOutputPath) return;
    try {
      await invoke("open_export_folder", { path: exportOutputPath });
    } catch (error) {
      const message = localizedError(error, "Не удалось открыть папку с файлом экспорта.");
      setExportError(message);
      setErrorNotice(message);
    }
  }

  function togglePlayback() {
    const video = videoRef.current;
    if (!video || !activeClip || projectBusy) return;
    if (playing) {
      video.pause();
      setPlaying(false);
      return;
    }
    video.playbackRate = activeClip.speed;
    if (video.currentTime < activeClip.sourceIn || video.currentTime >= activeClip.sourceOut) {
      video.currentTime = activeClip.sourceIn;
    }
    video.volume = clipAudioVolume(
      activeClip,
      Math.max(0, (video.currentTime - activeClip.sourceIn) / activeClip.speed),
    );
    advancedClipId.current = null;
    setPlaying(true);
  }

  function advancePreview() {
    if (!activeClip || advancedClipId.current === activeClip.id) return;
    advancedClipId.current = activeClip.id;
    if (previewIndex + 1 < clips.length) {
      const nextIndex = previewIndex + 1;
      const nextClip = clips[nextIndex];
      const overlap = transitionDuration(nextClip.transitionIn);
      const sourceTime = nextClip.sourceIn + overlap * nextClip.speed;
      const timelinePosition = timelineClipStart(clips, nextIndex) + overlap;
      pendingSeekRef.current = { clipId: nextClip.id, sourceTime };
      pendingPlayheadRef.current = timelinePosition;
      setPlayhead(timelinePosition);
      setPreviewIndex(nextIndex);
    } else {
      setPlaying(false);
      if (videoRef.current && activeClip) {
        videoRef.current.currentTime = activeClip.sourceIn;
      }
    }
  }

  return (
    <main
      className={`app-shell ${recoveryPending ? "recovery-pending" : ""}`}
      onKeyDownCapture={(event) => {
        if (
          recoveryPending &&
          !(event.target as HTMLElement).closest(".recovery-banner")
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {fileDragActive && (
        <div className="file-drop-overlay" role="status" aria-live="polite">
          <strong>Отпустите видео, чтобы добавить в проект</strong>
          <span>Клипы появятся в конце таймлайна</span>
        </div>
      )}
      {musicTrack && (
        <audio
          ref={audioRef}
          src={convertFileSrc(musicTrack.path)}
          preload="auto"
          onError={() => setErrorNotice("Не удалось открыть музыкальный файл для предпросмотра.")}
        />
      )}
      <header className="topbar">
        <div className="brand">
          <FrameMark className="brand-mark" />
          <span>frame</span>
          <span className="brand-divider" />
          {editingProjectName ? (
            <input
              className="project-name-input"
              type="text"
              aria-label="Название проекта"
              value={projectNameDraft}
              maxLength={80}
              autoFocus
              onChange={(event) => setProjectNameDraft(event.currentTarget.value)}
              onBlur={finishProjectRename}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  finishProjectRename();
                } else if (event.key === "Escape") {
                  setProjectNameDraft(projectName);
                  setEditingProjectName(false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="project-name"
              title={`Переименовать проект · ${projectPath ?? projectName}`}
              aria-label={`Переименовать проект: ${projectName}`}
              disabled={projectBusy || busy || recoveryPending}
              onClick={beginProjectRename}
            >
              {projectName}{projectDirty ? " •" : ""}
            </button>
          )}
        </div>
        <div className="topbar-actions">
          <span className="status-dot" />
          <span className="local-label">Файлы только на этом устройстве</span>
          <button
            className="button button-secondary"
            onClick={() => void openProject()}
            disabled={projectBusy || busy || recoveryPending}
          >
            Открыть проект
          </button>
          <button
            className="button button-secondary"
            onClick={() => void saveProject()}
            disabled={projectBusy || busy || recoveryPending}
          >
            Сохранить проект
          </button>
          <button
            className="button button-primary"
            onClick={openExportDialog}
            disabled={busy || projectBusy || recoveryPending || clips.length === 0 || cropMode}
          >
            {busy ? "Экспорт…" : "Экспорт MP4"}
          </button>
        </div>
      </header>

      <section
        className="workspace"
        ref={workspaceRef}
        style={{
          gridTemplateColumns: `minmax(${MIN_MEDIA_PANEL_WIDTH}px, ${workspacePanelWidths.media}px) ${WORKSPACE_DIVIDER_WIDTH}px minmax(${MIN_PREVIEW_PANEL_WIDTH}px, 1fr) ${WORKSPACE_DIVIDER_WIDTH}px minmax(${MIN_INSPECTOR_PANEL_WIDTH}px, ${workspacePanelWidths.inspector}px)`,
        }}
      >
        {recoveryPending && recoveryDraft && (
          <div className="recovery-banner" role="status">
            <span className="recovery-symbol" aria-hidden="true">↻</span>
            <div className="recovery-copy">
              <strong>Найден черновик восстановления</strong>
              <small>
                Автосохранение · {new Date(recoveryDraft.savedAt).toLocaleString("ru-RU")}
              </small>
            </div>
            <button type="button" className="recovery-restore" onClick={restoreRecovery}>
              Восстановить
            </button>
            <button type="button" className="recovery-discard" onClick={() => void discardRecovery()}>
              Удалить черновик
            </button>
          </div>
        )}
        <aside className={`media-panel ${recoveryPending ? "recovery-blocked" : ""}`}>
          <div className="panel-heading">
            <div>
              <span className="eyebrow">МЕДИА</span>
              <h1>Медиафайлы</h1>
            </div>
            <span className="count-badge font-mono">{clips.length + (musicTrack ? 1 : 0)}</span>
          </div>
          <div
            className="media-tabs"
            role="tablist"
            aria-label="Тип медиафайлов"
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const nextTab = mediaTab === "video" ? "audio" : "video";
              setMediaTab(nextTab);
              document.getElementById(`media-tab-${nextTab}`)?.focus();
            }}
          >
            <button
              id="media-tab-video"
              type="button"
              role="tab"
              aria-selected={mediaTab === "video"}
              aria-controls="media-panel-content"
              tabIndex={mediaTab === "video" ? 0 : -1}
              onClick={() => setMediaTab("video")}
            >
              Видео <span className="media-tab-count">{clips.length}</span>
            </button>
            <button
              id="media-tab-audio"
              type="button"
              role="tab"
              aria-selected={mediaTab === "audio"}
              aria-controls="media-panel-content"
              tabIndex={mediaTab === "audio" ? 0 : -1}
              onClick={() => setMediaTab("audio")}
            >
              Аудио <span className="media-tab-count">{musicTrack ? 1 : 0}</span>
            </button>
          </div>
          <div className="media-actions">
            <button
              type="button"
              onClick={() => {
                setMediaTab("video");
                void importVideos();
              }}
              disabled={projectBusy || busy || recoveryPending}
            >
              ＋ Видео
            </button>
            <span
              className="media-action-tooltip"
              title={musicTrack ? "В проекте поддерживается одна музыкальная дорожка. Удалите текущую, чтобы добавить другую." : undefined}
            >
              <button
                type="button"
                onClick={() => {
                  setMediaTab("audio");
                  void importMusic();
                }}
                disabled={projectBusy || busy || recoveryPending || Boolean(musicTrack)}
                title={musicTrack ? "В проекте поддерживается одна музыкальная дорожка." : undefined}
              >
                ＋ Музыка
              </button>
            </span>
          </div>
          <div
            className="media-list"
            id="media-panel-content"
            role="tabpanel"
            aria-labelledby={`media-tab-${mediaTab}`}
          >
            {mediaTab === "video" ? (
              clips.length === 0 ? (
                <div className="empty-media">
                  <p>Видео ещё не добавлены</p>
                </div>
              ) : (
                clips.map((clip, index) => {
                  const missing = missingMediaPaths.has(clip.path);
                  return (
                    <div
                      className={`media-item ${previewIndex === index && !musicSelected ? "is-selected" : ""} ${missing ? "media-item-missing" : ""}`}
                      key={clip.id}
                    >
                      <button
                        type="button"
                        className="media-select"
                        onClick={() => selectClip(index)}
                        disabled={projectBusy || recoveryPending}
                      >
                        <span className="media-thumb">▶</span>
                        <span className="media-meta">
                          <strong title={clip.name}>{clip.name}</strong>
                          <small className="font-mono">
                            {clip.width} × {clip.height} · {formatTime(clipLength(clip))}
                          </small>
                        </span>
                      </button>
                      {missing && (
                        <>
                          <span className="missing-badge">НЕТ ФАЙЛА</span>
                          <button
                            type="button"
                            className="media-relink"
                            onClick={() => void relinkVideo(clip)}
                            disabled={projectBusy || busy || recoveryPending}
                          >
                            Найти…
                          </button>
                        </>
                      )}
                    </div>
                  );
                })
              )
            ) : musicTrack ? (
              <div
                className={`media-item music-media ${musicSelected ? "is-selected" : ""} ${missingMediaPaths.has(musicTrack.path) ? "media-item-missing" : ""}`}
              >
                <button
                  type="button"
                  className="media-select"
                  onClick={() => selectMusicSegment(musicTrack.segments[0].id)}
                  disabled={projectBusy || recoveryPending}
                >
                  <span className="media-thumb audio-thumb">♫</span>
                  <span className="media-meta">
                    <strong title={musicTrack.name}>{musicTrack.name}</strong>
                    <small className="font-mono">
                      Музыка · {formatTime(musicTrack.duration)}
                      {musicTrack.segments.length > 1
                        ? ` · ${musicTrack.segments.length} фрагм.`
                        : ""}
                    </small>
                  </span>
                </button>
                {missingMediaPaths.has(musicTrack.path) && (
                  <>
                    <span className="missing-badge">НЕТ ФАЙЛА</span>
                    <button
                      type="button"
                      className="media-relink"
                      onClick={() => void relinkMusic(musicTrack)}
                      disabled={projectBusy || busy || recoveryPending}
                    >
                      Найти…
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div className="empty-media">
                <p>Аудио ещё не добавлено</p>
              </div>
            )}
          </div>
          <div className="panel-footnote">
            <span className="lock-icon">●</span>
            Медиафайлы не копируются в проект
          </div>
        </aside>

        <div
          className="workspace-divider workspace-divider-media"
          role="separator"
          aria-label="Изменить ширину медиапанели"
          aria-orientation="vertical"
          aria-valuemin={mediaPanelBounds.min}
          aria-valuemax={mediaPanelBounds.max}
          aria-valuenow={workspacePanelWidths.media}
          aria-valuetext={`Ширина медиапанели: ${workspacePanelWidths.media} пикселей`}
          tabIndex={0}
          onPointerDown={(event) => beginWorkspaceResize(event, "media")}
          onPointerMove={continueWorkspaceResize}
          onPointerUp={endWorkspaceResize}
          onPointerCancel={endWorkspaceResize}
          onLostPointerCapture={endWorkspaceResize}
          onKeyDown={(event) => handleWorkspaceResizeKeyDown(event, "media")}
        />

        <section className={`preview-panel ${recoveryPending ? "recovery-blocked" : ""}`}>
          <div className="preview-heading">
            <div>
              <span className="eyebrow">ПРЕДПРОСМОТР</span>
              <h2>{activeClip ? activeClip.name : "Окно предпросмотра"}</h2>
            </div>
            <span className="preview-format font-mono">16:9 · H.264</span>
          </div>
          <div
            className={`preview-stage ${cropMode ? "crop-mode-active" : ""}`}
            ref={previewStageRef}
          >
            {activeClip && !missingMediaPaths.has(activeClip.path) ? (
              <div
                className="preview-video-frame"
                style={{
                  left: cropImageFrame.left,
                  top: cropImageFrame.top,
                  width: cropImageFrame.width,
                  height: cropImageFrame.height,
                }}
              >
                <video
                  key={`${activeClip.id}:${activeClip.path}`}
                  ref={videoRef}
                  className={`preview-video ${previewCrop ? "preview-video-cropped" : ""}`}
                  style={{
                    ...(previewCrop
                      ? {
                          width: `${100 / previewCrop.width}%`,
                          height: `${100 / previewCrop.height}%`,
                          left: `${(-previewCrop.x * 100) / previewCrop.width}%`,
                          top: `${(-previewCrop.y * 100) / previewCrop.height}%`,
                        }
                      : {}),
                    opacity: outgoingTransitionOpacity,
                  }}
                  src={convertFileSrc(activeClip.path)}
                  onTimeUpdate={(event) => {
                    const elapsedBeforeClip = timelineClipStart(clips, previewIndex);
                    const clipTimelinePosition = Math.max(
                      0,
                      (event.currentTarget.currentTime - activeClip.sourceIn) / activeClip.speed,
                    );
                    const timelinePosition = elapsedBeforeClip + clipTimelinePosition;
                    const transition = locateTimelinePosition(clips, timelinePosition)?.transition;
                    const outgoingVolumeFactor = transition
                      ? transition.type === "fade-black"
                        ? Math.max(0, 1 - transition.progress * 2)
                        : 1 - transition.progress
                      : 1;
                    event.currentTarget.volume = clipAudioVolume(
                      activeClip,
                      clipTimelinePosition,
                    ) * outgoingVolumeFactor;
                    setPlayhead(timelinePosition);
                    if (
                      event.currentTarget.currentTime >=
                      activeClip.sourceOut -
                        (clips[previewIndex + 1]?.transitionIn &&
                        clips[previewIndex + 1]?.transitionIn !== "none"
                          ? 0.001
                          : 0.04) *
                          activeClip.speed
                    ) {
                      event.currentTarget.pause();
                      advancePreview();
                    }
                  }}
                  onError={() =>
                    setNotice(
                      "Это видео можно экспортировать, но его кодек может не поддерживаться для предпросмотра на этом компьютере.",
                    )
                  }
                  onEnded={advancePreview}
                />
                {transitionIncomingClip &&
                  !missingMediaPaths.has(transitionIncomingClip.path) && (
                    <video
                      key={`transition:${transitionIncomingClip.id}:${transitionIncomingClip.path}`}
                      ref={transitionVideoRef}
                      className={`preview-video preview-transition-video ${transitionIncomingClip.crop ? "preview-video-cropped" : ""}`}
                      style={{
                        ...(transitionIncomingClip.crop
                          ? {
                              width: `${100 / transitionIncomingClip.crop.width}%`,
                              height: `${100 / transitionIncomingClip.crop.height}%`,
                              left: `${(-transitionIncomingClip.crop.x * 100) / transitionIncomingClip.crop.width}%`,
                              top: `${(-transitionIncomingClip.crop.y * 100) / transitionIncomingClip.crop.height}%`,
                            }
                          : {}),
                        opacity: incomingTransitionOpacity,
                      }}
                      src={convertFileSrc(transitionIncomingClip.path)}
                      playsInline
                      preload="auto"
                      aria-hidden="true"
                      onError={() =>
                        setNotice(
                          "Это видео можно экспортировать, но его кодек может не поддерживаться для предпросмотра на этом компьютере.",
                        )
                      }
                    />
                  )}
                {transitionBlackOpacity > 0 && (
                  <div
                    className="preview-transition-black"
                    style={{ opacity: transitionBlackOpacity }}
                    aria-hidden="true"
                  />
                )}
              </div>
            ) : activeClip ? (
              <div className="missing-preview">
                <strong>Исходный файл не найден</strong>
                <span>Переподключите видео, чтобы продолжить монтаж.</span>
                <button
                  type="button"
                  onClick={() => void relinkVideo(activeClip)}
                  disabled={projectBusy || busy || recoveryPending}
                >
                  Найти файл…
                </button>
              </div>
            ) : (
              <div className="preview-empty">
                <FrameMark className="preview-logo" />
                <p>Начните создавать своё видео.</p>
                <span>Добавьте видео, чтобы начать монтаж.</span>
              </div>
            )}
            {cropMode && cropDraft && cropImageFrame.width > 0 && (
              <div
                className="crop-overlay-layer"
                style={{
                  left: cropImageFrame.left,
                  top: cropImageFrame.top,
                  width: cropImageFrame.width,
                  height: cropImageFrame.height,
                }}
                onPointerMove={continueCropDrag}
                onPointerUp={endCropDrag}
                onPointerCancel={endCropDrag}
              >
                <div
                  className="crop-selection"
                  style={{
                    left: `${cropDraft.x * 100}%`,
                    top: `${cropDraft.y * 100}%`,
                    width: `${cropDraft.width * 100}%`,
                    height: `${cropDraft.height * 100}%`,
                  }}
                  onPointerDown={(event) => beginCropDrag(event, "move")}
                  role="group"
                  aria-label="Область кадрирования. Перетащите для перемещения."
                >
                  <div className="crop-grid" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                    <i />
                  </div>
                  {CROP_HANDLES.map(({ handle, label }) => (
                    <button
                      key={handle}
                      type="button"
                      className={`crop-handle crop-handle-${handle}`}
                      aria-label={label}
                      onPointerDown={(event) => beginCropDrag(event, handle)}
                    />
                  ))}
                </div>
              </div>
            )}
            {activeClip && !missingMediaPaths.has(activeClip.path) && (
              <button
                className="play-overlay"
                onClick={togglePlayback}
                aria-label={playing ? "Приостановить предпросмотр" : "Воспроизвести предпросмотр"}
                title={playing ? "Пауза (Space)" : "Воспроизвести (Space)"}
                disabled={cropMode || projectBusy}
              >
                {playing ? "Ⅱ" : "▶"}
              </button>
            )}
          </div>
          <div className="transport">
            <button
              className="transport-button"
              onClick={togglePlayback}
              disabled={!activeClip || missingMediaPaths.has(activeClip.path) || cropMode || projectBusy}
              aria-label={playing ? "Пауза" : "Воспроизвести"}
              title={playing ? "Пауза (Space)" : "Воспроизвести (Space)"}
            >
              {playing ? "Ⅱ" : "▶"}
            </button>
            <span className="timecode font-mono">
              {formatTime(playhead)}{" "}
              <span>/</span> {formatTime(totalDuration)}
            </span>
            <input
              className="transport-track"
              type="range"
              min="0"
              max={Math.max(totalDuration, 0.001)}
              step="0.01"
              value={Math.min(playhead, totalDuration)}
              aria-label="Перемотка видео"
              disabled={!activeClip || missingMediaPaths.has(activeClip.path) || busy || projectBusy || cropMode}
              style={{
                background: `linear-gradient(90deg, var(--accent) ${progressPercent}%, #343a35 ${progressPercent}%)`,
              }}
              onChange={(event) => seekToTimeline(Number(event.currentTarget.value))}
            />
            <span className="resolution-label font-mono">
              {activeClip ? `${activeClip.width} × ${activeClip.height}` : "1920 × 1080"}
            </span>
          </div>
        </section>

        <div
          className="workspace-divider workspace-divider-inspector"
          role="separator"
          aria-label="Изменить ширину панели настроек"
          aria-orientation="vertical"
          aria-valuemin={inspectorPanelBounds.min}
          aria-valuemax={inspectorPanelBounds.max}
          aria-valuenow={workspacePanelWidths.inspector}
          aria-valuetext={`Ширина панели настроек: ${workspacePanelWidths.inspector} пикселей`}
          tabIndex={0}
          onPointerDown={(event) => beginWorkspaceResize(event, "inspector")}
          onPointerMove={continueWorkspaceResize}
          onPointerUp={endWorkspaceResize}
          onPointerCancel={endWorkspaceResize}
          onLostPointerCapture={endWorkspaceResize}
          onKeyDown={(event) => handleWorkspaceResizeKeyDown(event, "inspector")}
        />

        <aside className={`inspector-panel ${recoveryPending ? "recovery-blocked" : ""}`}>
          <div className="inspector-heading">
            <div>
              <span className="eyebrow">
                {musicSelected && musicTrack ? "МУЗЫКАЛЬНАЯ ДОРОЖКА" : activeClip ? "ВЫБРАННЫЙ КЛИП" : "ПРОЕКТ"}
              </span>
              <h2>
                {musicSelected && musicTrack
                  ? "Свойства музыки"
                  : activeClip
                    ? "Свойства видео"
                    : "Свойства проекта"}
              </h2>
            </div>
          </div>
          {activeClip && !musicSelected && !cropMode && (
            <div className="inspector-tabs" role="tablist" aria-label="Настройки видеоклипа">
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "video"}
                className={inspectorTab === "video" ? "is-active" : ""}
                onClick={() => setInspectorTab("video")}
              >
                Видео
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "audio"}
                className={inspectorTab === "audio" ? "is-active" : ""}
                onClick={() => setInspectorTab("audio")}
              >
                Аудио
              </button>
            </div>
          )}
          {musicSelected && musicTrack && selectedMusicSegment ? (
            <>
              <section className="inspector-section">
                <h3>Исходный файл</h3>
                <dl className="inspector-properties audio-properties">
                  <div>
                    <dt>Название</dt>
                    <dd title={musicTrack.name}>{musicTrack.name}</dd>
                  </div>
                  <div>
                    <dt>Длительность</dt>
                    <dd className="font-mono">{formatTime(musicTrack.duration)}</dd>
                  </div>
                  <div>
                    <dt>Фрагмент</dt>
                    <dd className="font-mono">
                      {formatTime(musicSegmentLength(selectedMusicSegment))}
                    </dd>
                  </div>
                </dl>
                {missingMediaPaths.has(musicTrack.path) && (
                  <button
                    type="button"
                    className="inspector-action"
                    onClick={() => void relinkMusic(musicTrack)}
                    disabled={busy || projectBusy || recoveryPending}
                  >
                    Найти аудиофайл…
                  </button>
                )}
              </section>
              <section className="inspector-section">
                <h3>Обрезка</h3>
                <div className="inspector-trim-fields">
                  <label>
                    Начало
                    <span className="trim-input-wrap">
                      <input
                        type="number"
                        className="font-mono"
                        min="0"
                        max={Math.max(
                          0,
                          selectedMusicSegment.outPoint - Math.min(0.1, musicTrack.duration),
                        )}
                        step="0.1"
                        value={selectedMusicSegment.inPoint.toFixed(1)}
                        aria-label="Начало музыкального фрагмента в секундах"
                        disabled={busy || projectBusy || recoveryPending}
                        onChange={(event) =>
                          updateMusicTrim(
                            selectedMusicSegment.id,
                            "start",
                            Number(event.target.value),
                          )
                        }
                      />
                      <span className="trim-unit">с</span>
                    </span>
                  </label>
                  <label>
                    Конец
                    <span className="trim-input-wrap">
                      <input
                        type="number"
                        className="font-mono"
                        min={selectedMusicSegment.inPoint + Math.min(0.1, musicTrack.duration)}
                        max={musicTrack.duration}
                        step="0.1"
                        value={selectedMusicSegment.outPoint.toFixed(1)}
                        aria-label="Конец музыкального фрагмента в секундах"
                        disabled={busy || projectBusy || recoveryPending}
                        onChange={(event) =>
                          updateMusicTrim(
                            selectedMusicSegment.id,
                            "end",
                            Number(event.target.value),
                          )
                        }
                      />
                      <span className="trim-unit">с</span>
                    </span>
                  </label>
                </div>
              </section>
              <section className="inspector-section">
                <h3>Громкость</h3>
                <label className="volume-control">
                  <span>Уровень</span>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={Math.round(musicTrack.volume * 100)}
                    aria-label="Громкость музыки"
                    disabled={busy || projectBusy || recoveryPending}
                    style={{
                      background: `linear-gradient(90deg, #7a7d91 ${musicTrack.volume * 100}%, #3b3b42 ${musicTrack.volume * 100}%) center / 100% 4px no-repeat`,
                    }}
                    onPointerDown={beginEditTransaction}
                    onPointerUp={finishEditTransaction}
                    onPointerCancel={finishEditTransaction}
                    onBlur={finishEditTransaction}
                    onChange={(event) =>
                      updateMusicTrack({ volume: Number(event.currentTarget.value) / 100 })
                    }
                  />
                  <output className="font-mono">{Math.round(musicTrack.volume * 100)}%</output>
                </label>
              </section>
              <section className="inspector-section music-fade-controls">
                <h3>Появление и затухание</h3>
                <label className="music-fade-control">
                  <span>
                    <span>Появление</span>
                    <output className="font-mono">{musicTrack.fadeIn.toFixed(1)} с</output>
                  </span>
                  <input
                    type="range"
                    min="0"
                    max={musicFadeMax}
                    step="0.1"
                    value={musicTrack.fadeIn}
                    aria-label="Длительность плавного появления музыки"
                    disabled={busy || projectBusy || recoveryPending}
                    style={{
                      background: `linear-gradient(90deg, #7a7d91 ${(musicTrack.fadeIn / musicFadeMax) * 100}%, #3b3b42 ${(musicTrack.fadeIn / musicFadeMax) * 100}%) center / 100% 4px no-repeat`,
                    }}
                    onPointerDown={beginEditTransaction}
                    onPointerUp={finishEditTransaction}
                    onPointerCancel={finishEditTransaction}
                    onBlur={finishEditTransaction}
                    onChange={(event) => updateMusicTrack({ fadeIn: Number(event.currentTarget.value) })}
                  />
                </label>
                <label className="music-fade-control">
                  <span>
                    <span>Затухание</span>
                    <output className="font-mono">{musicTrack.fadeOut.toFixed(1)} с</output>
                  </span>
                  <input
                    type="range"
                    min="0"
                    max={musicFadeMax}
                    step="0.1"
                    value={musicTrack.fadeOut}
                    aria-label="Длительность затухания музыки"
                    disabled={busy || projectBusy || recoveryPending}
                    style={{
                      background: `linear-gradient(90deg, #7a7d91 ${(musicTrack.fadeOut / musicFadeMax) * 100}%, #3b3b42 ${(musicTrack.fadeOut / musicFadeMax) * 100}%) center / 100% 4px no-repeat`,
                    }}
                    onPointerDown={beginEditTransaction}
                    onPointerUp={finishEditTransaction}
                    onPointerCancel={finishEditTransaction}
                    onBlur={finishEditTransaction}
                    onChange={(event) => updateMusicTrack({ fadeOut: Number(event.currentTarget.value) })}
                  />
                </label>
              </section>
            </>
          ) : activeClip && cropMode && cropDraft ? (
            <section className="inspector-section crop-controls">
              <h3>Соотношение сторон</h3>
              <div className="crop-aspect-options">
                {CROP_ASPECT_OPTIONS.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    className={cropAspect === value ? "is-selected" : ""}
                    aria-pressed={cropAspect === value}
                    onClick={() => chooseCropAspect(value)}
                    disabled={projectBusy}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p>Переместите рамку на видео или потяните за её края.</p>
              <div className="crop-actions">
                <button
                  type="button"
                  disabled={projectBusy}
                  onClick={() => {
                    setCropDraft({ ...FULL_CROP });
                    setCropAspect("free");
                  }}
                >
                  Сбросить
                </button>
                <button type="button" onClick={cancelCrop} disabled={projectBusy}>
                  Отмена
                </button>
                <button
                  type="button"
                  className="crop-apply"
                  onClick={applyCrop}
                  disabled={projectBusy}
                >
                  Применить
                </button>
              </div>
            </section>
          ) : activeClip ? (
            <>
              {inspectorTab === "video" ? (
                <>
                  <section className="inspector-section">
                    <h3>Исходный файл</h3>
                    <dl className="inspector-properties">
                      <div>
                        <dt>Название</dt>
                        <dd title={activeClip.name}>{activeClip.name}</dd>
                      </div>
                      <div>
                        <dt>Длительность</dt>
                        <dd className="font-mono">{formatTime(activeClip.duration)}</dd>
                      </div>
                      <div>
                        <dt>Разрешение</dt>
                        <dd className="font-mono">{activeClip.width} × {activeClip.height}</dd>
                      </div>
                      <div>
                        <dt>Фрагмент</dt>
                        <dd className="font-mono">{formatTime(clipLength(activeClip))}</dd>
                      </div>
                    </dl>
                  </section>
                  {hasTransitionNeighbor && (
                    <section className="inspector-section transition-controls">
                      <h3>Плавный переход</h3>
                      <p className="inspector-help">
                        {previewIndex > 0
                          ? `${clips[previewIndex - 1].name} → ${activeClip.name}`
                          : `${activeClip.name} → ${clips[previewIndex + 1].name}`}
                      </p>
                      <select
                        className="transition-select"
                        value={selectedTransition}
                        aria-label="Тип плавного перехода"
                        disabled={
                          busy ||
                          projectBusy ||
                          (!transitionBoundaryValid && selectedTransition === "none")
                        }
                        onChange={(event) =>
                          updateClipTransition(
                            transitionBoundaryIndex,
                            event.currentTarget.value as ClipTransition,
                          )
                        }
                      >
                        <option value="none">Нет</option>
                        <option value="dissolve" disabled={!transitionBoundaryValid}>
                          Растворение · 0,5 с
                        </option>
                        <option value="fade-black" disabled={!transitionBoundaryValid}>
                          Через чёрный · 0,5 с
                        </option>
                      </select>
                      {!transitionBoundaryValid && selectedTransition === "none" && (
                        <p className="inspector-help">
                          Для перехода оба фрагмента должны длиться не менее 0,5 с.
                        </p>
                      )}
                    </section>
                  )}
                  <section className="inspector-section">
                    <h3>Обрезка</h3>
                    <div className="inspector-trim-fields">
                      <label>
                        Начало
                        <span className="trim-input-wrap">
                          <input
                            type="number"
                            className="font-mono"
                            min="0"
                            max={Math.max(
                              0,
                              Math.min(activeClip.sourceOut, activeClip.duration) -
                                minimumTrimDuration,
                            )}
                            step="0.1"
                            value={activeClip.sourceIn.toFixed(1)}
                            aria-label={`Начало фрагмента в секундах для клипа ${activeClip.name}`}
                            disabled={busy || projectBusy}
                            onChange={(event) =>
                              updateClipTrim(
                                activeClip.id,
                                "start",
                                event.currentTarget.valueAsNumber,
                              )
                            }
                            onBlur={(event) =>
                              updateClipTrim(
                                activeClip.id,
                                "start",
                                event.currentTarget.valueAsNumber,
                              )
                            }
                          />
                          <span className="trim-unit">с</span>
                        </span>
                      </label>
                      <label>
                        Конец
                        <span className="trim-input-wrap">
                          <input
                            type="number"
                            className="font-mono"
                            min={Math.min(
                              activeClip.duration,
                              activeClip.sourceIn + minimumTrimDuration,
                            )}
                            max={activeClip.duration}
                            step="0.1"
                            value={Math.min(
                              Number(activeClip.sourceOut.toFixed(1)),
                              activeClip.duration,
                            )}
                            aria-label={`Конец фрагмента в секундах для клипа ${activeClip.name}`}
                            disabled={busy || projectBusy}
                            onChange={(event) =>
                              updateClipTrim(
                                activeClip.id,
                                "end",
                                event.currentTarget.valueAsNumber,
                              )
                            }
                            onBlur={(event) =>
                              updateClipTrim(
                                activeClip.id,
                                "end",
                                event.currentTarget.valueAsNumber,
                              )
                            }
                          />
                          <span className="trim-unit">с</span>
                        </span>
                      </label>
                    </div>
                  </section>
                  <section className="inspector-section speed-controls">
                    <h3>Скорость</h3>
                    <label className="speed-control">
                      <input
                        type="range"
                        min="0.25"
                        max="2"
                        step="0.05"
                        value={activeClip.speed}
                        aria-label={`Скорость клипа ${activeClip.name}`}
                        disabled={busy || projectBusy}
                        onPointerDown={beginEditTransaction}
                        onPointerUp={finishEditTransaction}
                        onPointerCancel={finishEditTransaction}
                        onBlur={finishEditTransaction}
                        onChange={(event) =>
                          updateClip(activeClip.id, { speed: Number(event.currentTarget.value) })
                        }
                      />
                      <output className="font-mono">{activeClip.speed.toFixed(2).replace(/0$/, "")}×</output>
                    </label>
                    <div className="speed-presets" aria-label="Быстрые настройки скорости">
                      {[0.5, 1, 1.5, 2].map((speed) => (
                        <button
                          key={speed}
                          type="button"
                          aria-pressed={Math.abs(activeClip.speed - speed) < 0.001}
                          className={Math.abs(activeClip.speed - speed) < 0.001 ? "is-selected" : ""}
                          disabled={busy || projectBusy}
                          onClick={() => updateClip(activeClip.id, { speed })}
                        >
                          {speed}×
                        </button>
                      ))}
                    </div>
                  </section>
                  <section className="inspector-section">
                    <p className="inspector-help">
                      {activeClip.crop ? "Кадр изменён." : "Показывается весь кадр."}
                    </p>
                    <button
                      type="button"
                      className="inspector-action inspector-crop-action"
                      onClick={startCrop}
                      disabled={busy || projectBusy}
                    >
                      Изменить кадр
                    </button>
                  </section>
                </>
              ) : (
                <section className="inspector-section clip-audio-controls">
                  <h3>Звук клипа</h3>
                  {activeClip.hasAudio ? (
                    <>
                      <label className="volume-control">
                        <span>Громкость</span>
                        <input
                          type="range"
                          min="0"
                          max="100"
                          step="1"
                          value={Math.round(activeClip.volume * 100)}
                          aria-label={`Громкость клипа ${activeClip.name}`}
                          disabled={busy || projectBusy}
                          style={{
                            background: `linear-gradient(90deg, #7a7d91 ${activeClip.volume * 100}%, #3b3b42 ${activeClip.volume * 100}%) center / 100% 4px no-repeat`,
                          }}
                          onPointerDown={beginEditTransaction}
                          onPointerUp={finishEditTransaction}
                          onPointerCancel={finishEditTransaction}
                          onBlur={finishEditTransaction}
                          onChange={(event) =>
                            updateClipVolume(activeClip.id, Number(event.currentTarget.value) / 100)
                          }
                        />
                        <output className="font-mono">{Math.round(activeClip.volume * 100)}%</output>
                      </label>
                      <button
                        type="button"
                        className="inspector-action"
                        disabled={busy || projectBusy}
                        onClick={() =>
                          updateClipVolume(activeClip.id, activeClip.volume === 0 ? 1 : 0)
                        }
                      >
                        {activeClip.volume === 0 ? "Восстановить звук" : "Выключить звук"}
                      </button>
                      <div className="music-fade-controls clip-fade-controls">
                        <h3>Появление и затухание</h3>
                        {([
                          ["audioFadeIn", "Появление"],
                          ["audioFadeOut", "Затухание"],
                        ] as const).map(([field, label]) => {
                          const value = activeClip[field];
                          const max = Math.min(10, clipLength(activeClip));
                          return (
                            <label className="music-fade-control" key={field}>
                              <span>
                                <span>{label}</span>
                                <output className="font-mono">{value.toFixed(1)} с</output>
                              </span>
                              <input
                                type="range"
                                min="0"
                                max={max}
                                step="0.1"
                                value={value}
                                aria-label={`${label} звука клипа ${activeClip.name}`}
                                disabled={busy || projectBusy}
                                style={{
                                  background: `linear-gradient(90deg, #7a7d91 ${(value / max) * 100}%, #3b3b42 ${(value / max) * 100}%) center / 100% 4px no-repeat`,
                                }}
                                onPointerDown={beginEditTransaction}
                                onPointerUp={finishEditTransaction}
                                onPointerCancel={finishEditTransaction}
                                onBlur={finishEditTransaction}
                                onChange={(event) =>
                                  updateClipAudioFade(activeClip.id, {
                                    [field]: Number(event.currentTarget.value),
                                  })
                                }
                              />
                            </label>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <p className="inspector-help">В исходном видео нет звуковой дорожки.</p>
                  )}
                </section>
              )}
            </>
          ) : (
            <div className="inspector-project">
              <div>
                <span>Название</span>
                <strong>{projectName}</strong>
              </div>
              <div>
                <span>Разрешение</span>
                <strong className="font-mono">
                  {clips[0] ? `${clips[0].width} × ${clips[0].height}` : "1920 × 1080"}
                </strong>
              </div>
              <div>
                <span>Длительность</span>
                <strong className="font-mono">{formatTime(totalDuration)}</strong>
              </div>
              <div>
                <span>Медиафайлов</span>
                <strong className="font-mono">{clips.length + (musicTrack ? 1 : 0)}</strong>
              </div>
              <p>Выберите клип на таймлайне, чтобы настроить его.</p>
            </div>
          )}
          {musicSelected && musicTrack ? (
            <button
              type="button"
              className="inspector-delete-footer"
              onClick={removeMusic}
              disabled={busy || projectBusy || recoveryPending}
            >
              Удалить музыкальную дорожку
            </button>
          ) : activeClip ? (
            <button
              type="button"
              className="inspector-delete-footer"
              onClick={() => removeClip(previewIndex)}
              disabled={busy || projectBusy || recoveryPending}
            >
              Удалить фрагмент
            </button>
          ) : null}
        </aside>
      </section>

      <section className={`timeline-panel ${recoveryPending ? "recovery-blocked" : ""}`}>
        <div className="timeline-heading">
          <div className="timeline-heading-meta">
            <span className="eyebrow">МОНТАЖ</span>
            <div className="timeline-heading-actions">
              <label className="timeline-zoom">
                <span>Масштаб</span>
                <button
                  type="button"
                  aria-label="Уменьшить масштаб таймлайна"
                  disabled={timelineScale <= 10 || projectBusy}
                  onClick={() => setTimelineScale((scale) => Math.max(10, scale - 10))}
                >
                  −
                </button>
                <input
                  type="range"
                  min="10"
                  max="120"
                  step="5"
                  value={timelineScale}
                  aria-label="Масштаб таймлайна"
                  disabled={projectBusy}
                  onChange={(event) => setTimelineScale(Number(event.currentTarget.value))}
                />
                <output className="font-mono">{Math.round((timelineScale / 50) * 100)}%</output>
                <button
                  type="button"
                  aria-label="Увеличить масштаб таймлайна"
                  disabled={timelineScale >= 120 || projectBusy}
                  onClick={() => setTimelineScale((scale) => Math.min(120, scale + 10))}
                >
                  +
                </button>
              </label>
              <button
                type="button"
                className="timeline-fit-button"
                title="По размеру окна"
                aria-label="По размеру окна"
                disabled={totalDuration <= 0 || busy || projectBusy}
                onClick={fitTimelineToView}
              >
                По окну
              </button>
              <span className="timeline-length font-mono">{formatTime(totalDuration)} всего</span>
            </div>
          </div>
          <div className="timeline-heading-title-tools">
            <h2>Таймлайн</h2>
            <div className="timeline-toolbar" aria-label="Инструменты монтажа">
              <button
                className="timeline-tool-button history-tool"
                title="Отменить последнее действие (Ctrl+Z)"
                aria-label="Отменить последнее действие"
                onClick={() => restoreHistory("undo")}
                disabled={!historyAvailability.canUndo || busy || projectBusy}
              >
                 <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                   <path d="M8 5 4 9l4 4M4 9h7a5 5 0 0 1 0 10H9" />
                 </svg>
                Отменить
              </button>
              <button
                className="timeline-tool-button history-tool"
                title="Повторить отменённое действие (Ctrl+Y или Ctrl+Shift+Z)"
                aria-label="Повторить отменённое действие"
                onClick={() => restoreHistory("redo")}
                disabled={!historyAvailability.canRedo || busy || projectBusy}
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="m12 5 4 4-4 4m4-4H9a5 5 0 0 0 0 10h2" />
                </svg>
                Повторить
              </button>
              <span className="toolbar-divider" aria-hidden="true" />
              <button
                className={`timeline-tool-button ${cropMode ? "crop-tool-active" : ""}`}
                title="Изменить видимую область выбранного кадра"
                onClick={startCrop}
                disabled={!activeClip || busy || projectBusy}
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M7 3H3v4m10-4h4v4m0 6v4h-4M3 13v4h4" />
                </svg>
                Кадрировать
              </button>
              <span className="toolbar-divider" aria-hidden="true" />
              <button
                className="timeline-tool-button split-tool"
                title="Разделить выбранный клип по плейхеду (S)"
                onClick={splitVideoAtPlayhead}
                disabled={!activeClip || musicSelected || busy || projectBusy || cropMode}
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <circle cx="5" cy="5" r="2" />
                  <circle cx="5" cy="15" r="2" />
                  <path d="m7 6.5 9 8.5M7 13.5 16 5" />
                </svg>
                Разделить
              </button>
              <button
                className="timeline-tool-button split-audio-tool"
                title="Разделить музыкальный фрагмент по плейхеду"
                onClick={splitMusicAtPlayhead}
                disabled={!musicTrack || busy || projectBusy || cropMode}
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <circle cx="5" cy="5" r="2" />
                  <circle cx="5" cy="15" r="2" />
                  <path d="m7 6.5 9 8.5M7 13.5 16 5" />
                </svg>
                Разделить аудио
              </button>
              <button
                className="timeline-tool-button"
                title="Удалить часть клипа слева от плейхеда"
                onClick={() => trimAtPlayhead("start")}
                disabled={!activeClip || busy || projectBusy || cropMode}
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M4 3v14m12-7H6m5-5-5 5 5 5" />
                </svg>
                Удалить слева
              </button>
              <button
                className="timeline-tool-button"
                title="Удалить часть клипа справа от плейхеда"
                onClick={() => trimAtPlayhead("end")}
                disabled={!activeClip || busy || projectBusy || cropMode}
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M16 3v14M4 10h10m-5-5 5 5-5 5" />
                </svg>
                Удалить справа
              </button>
              <button
                className="timeline-tool-button delete-tool"
                title={musicSelected ? "Удалить выбранный аудиофрагмент (Delete)" : "Удалить выбранный клип (Delete)"}
                onClick={() => {
                  if (musicSelected) removeSelectedMusicSegment();
                  else removeClip(previewIndex);
                }}
                disabled={
                  (musicSelected ? !musicTrack : !activeClip) || busy || projectBusy || cropMode
                }
              >
                <svg className="tool-icon" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="m5 5 10 10M15 5 5 15" />
                </svg>
                {musicSelected ? "Удалить фрагмент" : "Удалить клип"}
              </button>
              <span className="timeline-guidance">
                {activeClip
                  ? "Перетяните край клипа для точной подрезки"
                  : "Добавьте видео, чтобы начать монтаж"}
              </span>
            </div>
          </div>
        </div>
        {clips.length === 0 ? (
          <button
            className="timeline-empty"
            onClick={() => void importVideos()}
            disabled={projectBusy || busy || recoveryPending}
            aria-label="Добавить видео в таймлайн"
          >
            <span className="timeline-empty-icon">＋</span>
            <span className="timeline-empty-copy">
              <strong>Добавьте видео, чтобы начать монтаж</strong>
              <small>Нажмите, чтобы выбрать файл, или перетащите его в окно приложения</small>
            </span>
          </button>
        ) : (
          <div className="timeline-scroll" ref={timelineScrollRef}>
            <div className="timeline-content" style={{ width: `${timelineWidth}px` }}>
              <div
                className="timeline-ruler font-mono"
                aria-label="Линейка таймлайна. Перетащите курсор для перемотки."
                onPointerDown={beginTimelineScrub}
                onPointerMove={continueTimelineScrub}
                onPointerUp={endTimelineScrub}
                onPointerCancel={endTimelineScrub}
              >
                <div className="timeline-lane-label timeline-ruler-label" aria-hidden="true" />
                {timelineSegments.map((segment) => {
                  const clip = clips[segment.index];
                  return (
                    <div
                      className="timeline-ruler-segment"
                      key={clip.id}
                      data-clip-index={segment.index}
                      style={{
                        left: `${segment.left}px`,
                        width: `${segment.width}px`,
                      }}
                    >
                      <span>{formatTime(segment.startTime)}</span>
                      <span>{formatTime(segment.startTime + clipLength(clip))}</span>
                    </div>
                  );
                })}
              </div>
              {snapGuide && (
                <div
                  className="timeline-snap-guide"
                  style={{ left: `${snapGuide.x}px` }}
                  aria-hidden="true"
                />
              )}
              <div className="timeline-track" style={{ width: `${timelineWidth}px` }}>
                <div
                  className="timeline-playhead"
                  style={{ left: `${playheadLeft}px` }}
                  aria-hidden="true"
                >
                  <span className="timeline-playhead-head" />
                  <span className="timeline-playhead-line" />
                </div>
                <div className="video-track-row">
                  <div className="timeline-lane-label video-lane-label">Видео</div>
                  {timelineSegments.map((segment) => {
                    const index = segment.index;
                    const clip = clips[index];
                    const filmstripKey = timelineFilmstripKey(clip);
                    const filmstrip = timelineFilmstrips[filmstripKey];
                    const filmstripUnavailable = timelineFilmstripFailures[filmstripKey];
                    return (
                      <article
                        className={`clip-card ${previewIndex === index ? "clip-active" : ""} ${missingMediaPaths.has(clip.path) ? "clip-missing" : ""}`}
                        key={clip.id}
                        data-clip-index={index}
                        style={{
                          left: `${segment.left}px`,
                          width: `${segment.width}px`,
                          zIndex: index + 1,
                        }}
                        onClick={(event) => {
                          if (!projectBusy && !(event.target as HTMLElement).closest("button")) {
                            selectClip(index);
                          }
                        }}
                        onDragOver={(event) => {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "move";
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          if (!projectBusy) {
                            reorderClip(event.dataTransfer.getData("text/plain"), index);
                          }
                        }}
                      >
                        <div className="clip-topline">
                          {clip.transitionIn && clip.transitionIn !== "none" && (
                            <span
                              className={`clip-transition-indicator transition-${clip.transitionIn}`}
                              title={
                                clip.transitionIn === "dissolve"
                                  ? "Растворение · 0,5 с"
                                  : "Через чёрный · 0,5 с"
                              }
                              role="img"
                              aria-label={
                                clip.transitionIn === "dissolve"
                                  ? "Переход: растворение, 0,5 секунды"
                                  : "Переход: через чёрный, 0,5 секунды"
                              }
                            >
                              <svg viewBox="0 0 16 16" aria-hidden="true">
                                <path d="M2 5h9L8.5 2.5M11 5 8.5 7.5M14 11H5l2.5-2.5M5 11l2.5 2.5" />
                              </svg>
                            </span>
                          )}
                          <button
                            className="clip-title"
                            draggable={!busy}
                            aria-label={`Выбрать или перетащить клип ${clip.name}`}
                            aria-pressed={previewIndex === index}
                            onDragStart={(event) => {
                              event.dataTransfer.effectAllowed = "move";
                              event.dataTransfer.setData("text/plain", clip.id);
                            }}
                            onClick={() => selectClip(index)}
                          >
                            <span className="clip-grip" aria-hidden="true">⠿</span>
                            <span className="clip-play">▶</span>
                            <span>{clip.name}</span>
                          </button>
                          <div className="clip-actions">
                            <button
                              aria-label={`Удалить клип ${clip.name}`}
                              disabled={busy || projectBusy || cropMode}
                              onClick={() => removeClip(index)}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                        <div
                          className={`clip-filmstrip ${filmstripUnavailable ? "clip-filmstrip-unavailable" : ""}`}
                          aria-hidden="true"
                          style={
                            filmstrip
                              ? {
                                  backgroundImage: `url("${filmstrip}")`,
                                }
                              : undefined
                          }
                        >
                          {filmstripUnavailable && <span>Миниатюры недоступны</span>}
                        </div>
                        <button
                          className="trim-handle trim-handle-start"
                          aria-label={`Изменить начало клипа ${clip.name}`}
                          title="Перетащите, чтобы обрезать начало"
                          disabled={busy || projectBusy}
                          onPointerDown={(event) => beginTrimDrag(event, clip, "start")}
                          onPointerMove={continueTrimDrag}
                          onPointerUp={endTrimDrag}
                          onPointerCancel={endTrimDrag}
                        >
                          <span aria-hidden="true">⋮</span>
                        </button>
                        <button
                          className="trim-handle trim-handle-end"
                          aria-label={`Изменить конец клипа ${clip.name}`}
                          title="Перетащите, чтобы обрезать конец"
                          disabled={busy || projectBusy}
                          onPointerDown={(event) => beginTrimDrag(event, clip, "end")}
                          onPointerMove={continueTrimDrag}
                          onPointerUp={endTrimDrag}
                          onPointerCancel={endTrimDrag}
                        >
                          <span aria-hidden="true">⋮</span>
                        </button>
                      </article>
                    );
                  })}
                  <button
                    className="add-clip"
                    onClick={() => void importVideos()}
                    disabled={busy || projectBusy || recoveryPending}
                    aria-label="Добавить видео"
                    title="Добавить видеоклип"
                    style={{
                      left: `${timelineSegments.length
                        ? timelineSegments[timelineSegments.length - 1].left +
                          timelineSegments[timelineSegments.length - 1].width +
                          TIMELINE_GAP
                        : TIMELINE_TRACK_LABEL_WIDTH}px`,
                    }}
                  >
                    +
                  </button>
                </div>
                <div className="music-track-row">
                  <div className="timeline-lane-label audio-lane-label">Аудио</div>
                  {musicTrack ? (
                    <div className="music-clip-segments">
                      {displayedMusicSegments.map(({ segment, duration, start }) => {
                        const waveformKey = JSON.stringify([
                          musicTrack.path,
                          segment.id,
                          segment.inPoint,
                          segment.outPoint,
                        ]);
                        const waveform = timelineWaveforms[waveformKey]?.src;
                        const waveformUnavailable = timelineWaveformFailures[waveformKey];
                        const fadeInWidth =
                          duration > 0
                            ? (Math.min(
                                duration,
                                Math.max(0, musicTrack.fadeIn - start),
                              ) /
                                duration) *
                              100
                            : 0;
                        const fadeOutStart = displayedMusicDuration - musicTrack.fadeOut;
                        const fadeOutWidth =
                          duration > 0
                            ? (Math.min(
                                duration,
                                Math.max(0, start + duration - Math.max(start, fadeOutStart)),
                              ) /
                                duration) *
                              100
                            : 0;
                        return (
                          <div
                            className="music-clip-shell"
                            key={segment.id}
                            style={{
                              width: `${Math.max(TIMELINE_MIN_CLIP_WIDTH, duration * timelineScale)}px`,
                            }}
                          >
                            <button
                              type="button"
                              className={`music-clip ${musicSelected && selectedMusicSegment?.id === segment.id ? "music-clip-selected" : ""} ${missingMediaPaths.has(musicTrack.path) ? "music-clip-missing" : ""}`}
                              onClick={() => selectMusicSegment(segment.id)}
                              disabled={busy || projectBusy || recoveryPending}
                              aria-label={`Выбрать аудиофрагмент ${musicTrack.name}, ${formatTime(duration)}`}
                            >
                              <span className="music-clip-title">
                                ♫ <span className="font-mono">{formatTime(duration)}</span>
                                {" · "}{musicTrack.name}
                              </span>
                              <span className="music-waveform" aria-hidden="true">
                                {waveform ? (
                                  <img src={waveform} alt="" draggable={false} />
                                ) : waveformUnavailable ? (
                                  <span className="music-waveform-unavailable">
                                    Форма волны недоступна
                                  </span>
                                ) : (
                                  Array.from({ length: 56 }, (_, bar) => (
                                    <i
                                      key={bar}
                                      style={{ height: `${16 + ((bar * 23 + 17) % 70)}%` }}
                                    />
                                  ))
                                )}
                              </span>
                              <span
                                className="music-fade music-fade-in"
                                style={{ width: `${fadeInWidth}%` }}
                                aria-hidden="true"
                              />
                              <span
                                className="music-fade music-fade-out"
                                style={{ width: `${fadeOutWidth}%` }}
                                aria-hidden="true"
                              />
                            </button>
                            <button
                              type="button"
                              className="music-trim-handle music-trim-handle-start"
                              aria-label="Изменить начало аудиофрагмента"
                              title="Перетащите, чтобы обрезать начало аудиофрагмента"
                              disabled={busy || projectBusy || recoveryPending}
                              onPointerDown={(event) =>
                                beginMusicTrimDrag(event, segment, "start")
                              }
                              onPointerMove={continueMusicTrimDrag}
                              onPointerUp={endMusicTrimDrag}
                              onPointerCancel={endMusicTrimDrag}
                            >
                              <span aria-hidden="true">⋮</span>
                            </button>
                            <button
                              type="button"
                              className="music-trim-handle music-trim-handle-end"
                              aria-label="Изменить конец аудиофрагмента"
                              title="Перетащите, чтобы обрезать конец аудиофрагмента"
                              disabled={busy || projectBusy || recoveryPending}
                              onPointerDown={(event) =>
                                beginMusicTrimDrag(event, segment, "end")
                              }
                              onPointerMove={continueMusicTrimDrag}
                              onPointerUp={endMusicTrimDrag}
                              onPointerCancel={endMusicTrimDrag}
                            >
                              <span aria-hidden="true">⋮</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="music-track-empty"
                      onClick={() => void importMusic()}
                      disabled={busy || projectBusy || recoveryPending}
                    >
                      ＋ Добавить музыку
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
        {timelineError && clips.length > 0 && <p className="validation-message">{timelineError}</p>}
      </section>

      {exportDialogOpen && (
        <div
          className="export-dialog-backdrop"
          onMouseDown={(event) => {
            if (
              event.target === event.currentTarget &&
              exportDialogPhase !== "rendering"
            ) {
              setExportDialogOpen(false);
            }
          }}
        >
          <section
            className="export-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-dialog-title"
            aria-busy={exportDialogPhase === "rendering"}
          >
            <div className="export-dialog-heading">
              <div>
                <span className="eyebrow">СОХРАНЕНИЕ ВИДЕО</span>
                <h2 id="export-dialog-title">
                  {exportDialogPhase === "settings"
                    ? "Настройки экспорта"
                    : exportDialogPhase === "rendering"
                      ? "Создание MP4"
                      : exportDialogPhase === "complete"
                        ? "Экспорт завершён"
                        : exportDialogPhase === "cancelled"
                          ? "Экспорт отменён"
                          : "Не удалось экспортировать"}
                </h2>
              </div>
              <button
                type="button"
                aria-label="Закрыть окно экспорта"
                disabled={exportDialogPhase === "rendering"}
                onClick={() => setExportDialogOpen(false)}
              >
                ×
              </button>
            </div>
            {exportDialogPhase === "settings" ? (
              <>
                <p className="export-dialog-format font-mono">MP4 · H.264 · AAC · Rec.709 SDR</p>
                <label className="export-option">
                  <span>Разрешение</span>
                  <select
                    value={exportOptions.resolution}
                    onChange={(event) => {
                      const resolution = event.currentTarget.value as ExportOptions["resolution"];
                      setExportOptions((options) => ({ ...options, resolution }));
                    }}
                  >
                    <option value="720p">720p · 1280 × 720</option>
                    <option value="1080p">1080p · 1920 × 1080</option>
                    <option value="4k">4K · 3840 × 2160</option>
                  </select>
                </label>
                <label className="export-option">
                  <span>Частота кадров</span>
                  <select
                    value={exportOptions.frameRate}
                    onChange={(event) => {
                      const frameRate = event.currentTarget.value as ExportOptions["frameRate"];
                      setExportOptions((options) => ({ ...options, frameRate }));
                    }}
                  >
                    <option value="source">Как в первом видео</option>
                    <option value="30">30 кадров/с</option>
                    <option value="60">60 кадров/с</option>
                  </select>
                </label>
                <label className="export-option">
                  <span>Качество</span>
                  <select
                    value={exportOptions.quality}
                    onChange={(event) => {
                      const quality = event.currentTarget.value as ExportOptions["quality"];
                      setExportOptions((options) => ({ ...options, quality }));
                    }}
                  >
                    <option value="high">Высокое — CRF 18</option>
                    <option value="balanced">Сбалансированное — CRF 23</option>
                    <option value="light">Лёгкий файл — CRF 28</option>
                  </select>
                </label>
                <div className="export-estimate" aria-live="polite">
                  <span>Итоговое разрешение</span>
                  <strong className="font-mono">
                    {exportOptions.resolution === "4k"
                      ? "3840 × 2160"
                      : exportOptions.resolution === "1080p"
                        ? "1920 × 1080"
                        : "1280 × 720"}
                  </strong>
                  <span>Длительность</span>
                  <strong className="font-mono">{formatTime(totalDuration)}</strong>
                  <span>Примерный размер</span>
                  <strong className="font-mono">
                    ≈{" "}
                    {formatFileSize(
                      estimateExportSizeBytes(
                        totalDuration,
                        exportOptions.resolution,
                        exportOptions.frameRate,
                        exportOptions.quality,
                        clips[0]?.frameRate ?? 30,
                      ),
                    )}
                  </strong>
                </div>
                <p className="export-estimate-note">
                  Фактический размер зависит от движения и деталей в видео.
                </p>
                {exportError && <p className="export-dialog-error">{exportError}</p>}
                <div className="export-dialog-actions">
                  <button type="button" onClick={() => setExportDialogOpen(false)}>
                    Отмена
                  </button>
                  <button
                    type="button"
                    className="button-primary"
                    onClick={() => void exportMp4()}
                    disabled={busy}
                  >
                    Начать экспорт
                  </button>
                </div>
              </>
            ) : exportDialogPhase === "rendering" ? (
              <div className="export-dialog-state" role="status" aria-live="polite">
                <p>{progress?.message ?? "Подготовка видео"}</p>
                <div className="export-dialog-progress">
                  <span
                    style={{
                      transform: `scaleX(${(progress?.percent ?? 0) / 100})`,
                    }}
                  />
                </div>
                <strong className="export-dialog-percent">{progress?.percent ?? 0}%</strong>
                {exportOutputPath && (
                  <p className="export-dialog-path" title={exportOutputPath}>
                    {exportOutputPath}
                  </p>
                )}
                {exportError && <p className="export-dialog-error">{exportError}</p>}
                <div className="export-dialog-actions">
                  <button type="button" className="cancel-export" onClick={() => void cancelExport()}>
                    Отмена
                  </button>
                </div>
              </div>
            ) : exportDialogPhase === "complete" ? (
              <div className="export-dialog-state">
                <p className="export-dialog-success">
                  Видео успешно создано
                  {progress?.message === "Экспорт завершён" &&
                    exportOutputPath &&
                    ` · ${exportOutputPath.split(/[\\/]/).pop()}`}
                </p>
                {exportOutputPath && (
                  <p className="export-dialog-path" title={exportOutputPath}>
                    {exportOutputPath}
                  </p>
                )}
                <div className="export-dialog-actions">
                  <button type="button" onClick={() => setExportDialogOpen(false)}>
                    Закрыть
                  </button>
                  <button type="button" className="button-primary" onClick={() => void openExportFolder()}>
                    Открыть папку с файлом
                  </button>
                </div>
              </div>
            ) : (
              <div className="export-dialog-state">
                <p className={exportDialogPhase === "failed" ? "export-dialog-error" : ""}>
                  {exportDialogPhase === "cancelled"
                    ? "Экспорт остановлен. Временный файл удалён."
                    : exportError || "Экспорт не завершён."}
                </p>
                {exportDialogPhase === "cancelled" ? (
                  <div className="export-dialog-actions">
                    <button type="button" onClick={() => setExportDialogOpen(false)}>
                      Закрыть
                    </button>
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => setExportDialogPhase("settings")}
                    >
                      Вернуться к настройкам
                    </button>
                  </div>
                ) : (
                  <div className="export-dialog-actions">
                    <button type="button" onClick={() => setExportDialogOpen(false)}>
                      Закрыть
                    </button>
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => {
                        setExportError("");
                        setExportDialogPhase("settings");
                      }}
                    >
                      Повторить
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {!exportDialogOpen && (notice || progress) && (
        <div
          className={`notice ${noticeIsError && !busy ? "notice-error" : ""}`}
          role={noticeIsError && !busy ? "alert" : "status"}
        >
          <span>{busy && progress ? progress.message : notice}</span>
          {busy && progress && (
            <>
              <div className="export-progress">
                <span style={{ transform: `scaleX(${progress.percent / 100})` }} />
              </div>
              <strong>{progress.percent}%</strong>
              <button className="cancel-export" onClick={() => void cancelExport()}>
                Отмена
              </button>
            </>
          )}
          {!busy && (
            <button aria-label="Закрыть сообщение" onClick={() => setNotice("")}>
              ×
            </button>
          )}
        </div>
      )}
    </main>
  );
}

export default App;

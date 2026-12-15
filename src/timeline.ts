export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TimelineClip {
  id: string;
  path: string;
  name: string;
  duration: number;
  sourceIn: number;
  sourceOut: number;
  speed: number;
  width: number;
  height: number;
  frameRate: number;
  hasAudio: boolean;
  crop: CropRect | null;
  volume: number;
  audioFadeIn: number;
  audioFadeOut: number;
}

export interface MusicTrack {
  path: string;
  name: string;
  duration: number;
  segments: MusicSegment[];
  volume: number;
  fadeIn: number;
  fadeOut: number;
}

export interface MusicSegment {
  id: string;
  inPoint: number;
  outPoint: number;
}

export type MusicTrimEdge = "start" | "end";

export function musicSegmentLength(segment: MusicSegment): number {
  return segment.outPoint - segment.inPoint;
}

export function musicTrackDuration(track: MusicTrack): number {
  return track.segments.reduce((total, segment) => total + musicSegmentLength(segment), 0);
}

export function splitMusicSegmentAt(
  track: MusicTrack,
  segmentId: string,
  position: number,
  secondId: string,
): MusicTrack | null {
  const index = track.segments.findIndex((segment) => segment.id === segmentId);
  const segment = track.segments[index];
  if (
    !segment ||
    !Number.isFinite(position) ||
    position <= segment.inPoint + 0.1 ||
    position >= segment.outPoint - 0.1 ||
    !secondId ||
    track.segments.some((item) => item.id === secondId)
  ) {
    return null;
  }
  const split = [
    { ...segment, outPoint: position },
    { ...segment, id: secondId, inPoint: position },
  ];
  return {
    ...track,
    segments: [
      ...track.segments.slice(0, index),
      ...split,
      ...track.segments.slice(index + 1),
    ],
  };
}

export function trimMusicSegment(
  track: MusicTrack,
  segmentId: string,
  edge: MusicTrimEdge,
  sourceTime: number,
): MusicTrack {
  if (!Number.isFinite(sourceTime)) return track;
  const segment = track.segments.find((item) => item.id === segmentId);
  if (!segment) return track;
  const minimumLength = Math.min(0.1, track.duration);
  const inPoint =
    edge === "start"
      ? Math.min(segment.outPoint - minimumLength, Math.max(0, sourceTime))
      : segment.inPoint;
  const outPoint =
    edge === "end"
      ? Math.max(inPoint + minimumLength, Math.min(track.duration, sourceTime))
      : segment.outPoint;
  const segments = track.segments.map((item) =>
    item.id === segmentId ? { ...item, inPoint, outPoint } : item,
  );
  const selectedDuration = musicTrackDuration({ ...track, segments });
  return {
    ...track,
    segments,
    fadeIn: Math.min(track.fadeIn, selectedDuration),
    fadeOut: Math.min(track.fadeOut, selectedDuration),
  };
}

export function removeMusicSegment(
  track: MusicTrack,
  segmentId: string,
): MusicTrack | null {
  const segments = track.segments.filter((segment) => segment.id !== segmentId);
  if (segments.length === track.segments.length) return track;
  if (segments.length === 0) return null;
  const duration = musicTrackDuration({ ...track, segments });
  return {
    ...track,
    segments,
    fadeIn: Math.min(track.fadeIn, duration),
    fadeOut: Math.min(track.fadeOut, duration),
  };
}

export function validateMusicTrack(track: MusicTrack | null): string | null {
  if (!track) return null;
  const selectedDuration = musicTrackDuration(track);
  if (
    !track.path ||
    !Number.isFinite(track.duration) ||
    track.duration <= 0 ||
    !Number.isFinite(selectedDuration) ||
    track.segments.length === 0 ||
    track.segments.some(
      (segment) =>
        !segment.id ||
        !Number.isFinite(segment.inPoint) ||
        !Number.isFinite(segment.outPoint) ||
        segment.inPoint < 0 ||
        segment.outPoint <= segment.inPoint ||
        segment.outPoint > track.duration + 0.05,
    ) ||
    new Set(track.segments.map((segment) => segment.id)).size !== track.segments.length
  ) {
    return "Проверьте границы музыкального файла.";
  }
  if (!Number.isFinite(track.volume) || track.volume < 0 || track.volume > 1) {
    return "Проверьте громкость музыки.";
  }
  if (
    !Number.isFinite(track.fadeIn) ||
    !Number.isFinite(track.fadeOut) ||
    track.fadeIn < 0 ||
    track.fadeOut < 0 ||
    track.fadeIn > selectedDuration ||
    track.fadeOut > selectedDuration
  ) {
    return "Проверьте длительность затухания музыки.";
  }
  return null;
}

export function musicPlaybackVolume(
  track: MusicTrack,
  timelinePosition: number,
  projectDuration: number,
): number {
  const audibleDuration = Math.min(musicTrackDuration(track), projectDuration);
  if (
    !Number.isFinite(timelinePosition) ||
    timelinePosition < 0 ||
    timelinePosition >= audibleDuration
  ) {
    return 0;
  }
  let fade = 1;
  const fadeIn = Math.min(track.fadeIn, audibleDuration);
  const fadeOut = Math.min(track.fadeOut, audibleDuration);
  if (fadeIn > 0) fade *= Math.min(1, timelinePosition / fadeIn);
  if (fadeOut > 0 && timelinePosition > audibleDuration - fadeOut) {
    fade *= Math.min(1, (audibleDuration - timelinePosition) / fadeOut);
  }
  return track.volume * Math.max(0, fade);
}

export function isValidCropRect(crop: CropRect): boolean {
  return (
    Number.isFinite(crop.x) &&
    Number.isFinite(crop.y) &&
    Number.isFinite(crop.width) &&
    Number.isFinite(crop.height) &&
    crop.x >= 0 &&
    crop.y >= 0 &&
    crop.x <= 1 &&
    crop.y <= 1 &&
    crop.width > 0 &&
    crop.height > 0 &&
    crop.x + crop.width <= 1.000001 &&
    crop.y + crop.height <= 1.000001
  );
}

export function cropRectForAspect(
  sourceWidth: number,
  sourceHeight: number,
  aspect: number | null,
): CropRect {
  if (
    aspect === null ||
    !Number.isFinite(aspect) ||
    aspect <= 0 ||
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return { x: 0, y: 0, width: 1, height: 1 };
  }

  const normalizedAspect = (aspect * sourceHeight) / sourceWidth;
  if (normalizedAspect >= 1) {
    const height = 1 / normalizedAspect;
    return { x: 0, y: (1 - height) / 2, width: 1, height };
  }

  const width = normalizedAspect;
  return { x: (1 - width) / 2, y: 0, width, height: 1 };
}

export function clipLength(clip: TimelineClip): number {
  return (clip.sourceOut - clip.sourceIn) / clip.speed;
}

export function clampClipTrim(
  clip: TimelineClip,
  edge: "start" | "end",
  value: number,
): Pick<TimelineClip, "sourceIn" | "sourceOut"> {
  const sourceDuration = Math.max(0, clip.duration);
  const minimumLength = Math.min(0.1, sourceDuration);
  const maximumStart = Math.max(0, sourceDuration - minimumLength);
  const sourceIn = Math.min(Math.max(clip.sourceIn, 0), maximumStart);
  const sourceOut = Math.min(
    Math.max(clip.sourceOut, sourceIn + minimumLength),
    sourceDuration,
  );
  const requestedValue = Number.isFinite(value)
    ? value
    : edge === "start"
      ? sourceIn
      : sourceOut;

  if (edge === "start") {
    return {
      sourceIn: Math.min(Math.max(requestedValue, 0), sourceOut - minimumLength),
      sourceOut,
    };
  }
  return {
    sourceIn,
    sourceOut: Math.min(
      Math.max(requestedValue, sourceIn + minimumLength),
      sourceDuration,
    ),
  };
}

export function clipAudioVolume(clip: TimelineClip, timelinePosition: number): number {
  const duration = clipLength(clip);
  if (!Number.isFinite(timelinePosition) || timelinePosition < 0 || timelinePosition >= duration) {
    return 0;
  }
  let fade = 1;
  if (clip.audioFadeIn > 0) fade *= Math.min(1, timelinePosition / clip.audioFadeIn);
  if (clip.audioFadeOut > 0 && timelinePosition > duration - clip.audioFadeOut) {
    fade *= Math.min(1, (duration - timelinePosition) / clip.audioFadeOut);
  }
  return clip.volume * Math.max(0, fade);
}

export function splitClipAt(
  clip: TimelineClip,
  position: number,
  secondId: string,
): [TimelineClip, TimelineClip] | null {
  const leftDuration = (position - clip.sourceIn) / clip.speed;
  const rightDuration = (clip.sourceOut - position) / clip.speed;
  if (
    !Number.isFinite(position) ||
    leftDuration <= 0.100000001 ||
    rightDuration <= 0.100000001 ||
    secondId === clip.id
  ) {
    return null;
  }

  return [
    {
      ...clip,
      sourceOut: position,
      audioFadeIn: Math.min(clip.audioFadeIn, leftDuration),
      audioFadeOut: 0,
    },
    {
      ...clip,
      id: secondId,
      sourceIn: position,
      audioFadeIn: 0,
      audioFadeOut: Math.min(clip.audioFadeOut, rightDuration),
    },
  ];
}

export function timelineDuration(clips: TimelineClip[]): number {
  return clips.reduce((total, clip) => total + clipLength(clip), 0);
}

export interface TimelineLocation {
  clipIndex: number;
  sourceTime: number;
  timelineTime: number;
}

export function locateTimelinePosition(
  clips: TimelineClip[],
  position: number,
): TimelineLocation | null {
  if (clips.length === 0 || !Number.isFinite(position)) return null;

  const duration = timelineDuration(clips);
  const timelineTime = Math.min(Math.max(position, 0), Math.max(0, duration - 0.001));
  let elapsed = 0;

  for (let clipIndex = 0; clipIndex < clips.length; clipIndex += 1) {
    const clip = clips[clipIndex];
    const length = clipLength(clip);
    if (timelineTime < elapsed + length || clipIndex === clips.length - 1) {
      return {
        clipIndex,
        sourceTime:
          clip.sourceIn + Math.min(Math.max(0, timelineTime - elapsed), length) * clip.speed,
        timelineTime,
      };
    }
    elapsed += length;
  }

  return null;
}

export function validateTimeline(clips: TimelineClip[]): string | null {
  if (clips.length === 0) return "Добавьте хотя бы один видеоклип.";

  for (const clip of clips) {
    if (
      !Number.isFinite(clip.sourceIn) ||
      !Number.isFinite(clip.sourceOut) ||
      clip.sourceIn < 0 ||
      clip.sourceOut <= clip.sourceIn ||
      clip.sourceOut > clip.duration + 0.05
    ) {
      return `Проверьте границы фрагмента «${clip.name}».`;
    }
    if (!Number.isFinite(clip.speed) || clip.speed < 0.25 || clip.speed > 2) {
      return `Проверьте скорость клипа «${clip.name}».`;
    }
    if (clip.crop && !isValidCropRect(clip.crop)) {
      return `Проверьте область кадрирования клипа «${clip.name}».`;
    }
    if (!Number.isFinite(clip.volume) || clip.volume < 0 || clip.volume > 1) {
      return `Проверьте громкость клипа «${clip.name}».`;
    }
    const duration = clipLength(clip);
    if (
      !Number.isFinite(clip.audioFadeIn) ||
      !Number.isFinite(clip.audioFadeOut) ||
      clip.audioFadeIn < 0 ||
      clip.audioFadeOut < 0 ||
      clip.audioFadeIn > duration ||
      clip.audioFadeOut > duration
    ) {
      return `Проверьте появление и затухание звука клипа «${clip.name}».`;
    }
    if (!Number.isFinite(clip.frameRate) || clip.frameRate < 1 || clip.frameRate > 240) {
      return `Проверьте частоту кадров клипа «${clip.name}».`;
    }
  }

  return null;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const remainder = wholeSeconds % 60;
  const hours = Math.floor(minutes / 60);
  const minutePart = String(minutes % 60).padStart(2, "0");
  const secondPart = String(remainder).padStart(2, "0");
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${minutePart}:${secondPart}`
    : `${minutePart}:${secondPart}`;
}

export function estimateExportSizeBytes(
  durationSeconds: number,
  resolution: "720p" | "1080p" | "4k",
  frameRate: "source" | "30" | "60",
  quality: "standard" | "high",
  sourceFrameRate = 30,
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  const expectedVideoBitrateMbps = {
    "720p": { standard: 4.5, high: 7 },
    "1080p": { standard: 8, high: 12 },
    "4k": { standard: 30, high: 45 },
  }[resolution][quality];
  const outputFrameRate = frameRate === "source" ? sourceFrameRate : Number(frameRate);
  if (!Number.isFinite(outputFrameRate) || outputFrameRate <= 0) return 0;

  const videoBitsPerSecond = expectedVideoBitrateMbps * 1_000_000 * (outputFrameRate / 30);
  const audioBitsPerSecond = 192_000;
  const containerOverhead = 1.03;
  return (durationSeconds * (videoBitsPerSecond + audioBitsPerSecond) * containerOverhead) / 8;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(value);
  return `${formatted} ${units[unitIndex]}`;
}

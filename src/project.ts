import {
  validateMusicTrack,
  validateTimeline,
  type MusicTrack,
  type MusicSegment,
  type TimelineClip,
} from "./timeline";

export interface ProjectDocument {
  version: 2;
  clips: TimelineClip[];
  musicTrack?: MusicTrack;
}

export interface ProjectState {
  clips: TimelineClip[];
  musicTrack: MusicTrack | null;
}

export function serializeProject(clips: TimelineClip[], musicTrack: MusicTrack | null = null): string {
  return JSON.stringify(
    { version: 2, clips, ...(musicTrack ? { musicTrack } : {}) } satisfies ProjectDocument,
    null,
    2,
  );
}

export function parseProjectDocument(serialized: string): ProjectState {
  let document: unknown;
  try {
    document = JSON.parse(serialized);
  } catch {
    throw new Error("Файл проекта повреждён или имеет неверный формат.");
  }

  if (
    !document ||
    typeof document !== "object" ||
    !("version" in document) ||
    (document.version !== 1 && document.version !== 2) ||
    !("clips" in document) ||
    !Array.isArray(document.clips)
  ) {
    throw new Error("Версия или формат файла проекта не поддерживается.");
  }

  const clips = document.clips as unknown[];
  const ids = new Set<string>();
  for (const clip of clips) {
    if (
      !clip ||
      typeof clip !== "object" ||
      !("id" in clip) ||
      typeof clip.id !== "string" ||
      !clip.id ||
      !("path" in clip) ||
      typeof clip.path !== "string" ||
      !clip.path ||
      !("name" in clip) ||
      typeof clip.name !== "string" ||
      !("duration" in clip) ||
      typeof clip.duration !== "number" ||
      !Number.isFinite(clip.duration) ||
      clip.duration <= 0 ||
      !("width" in clip) ||
      typeof clip.width !== "number" ||
      !Number.isFinite(clip.width) ||
      clip.width <= 0 ||
      !("height" in clip) ||
      typeof clip.height !== "number" ||
      !Number.isFinite(clip.height) ||
      clip.height <= 0 ||
      ("frameRate" in clip &&
        (typeof clip.frameRate !== "number" ||
          !Number.isFinite(clip.frameRate) ||
          clip.frameRate < 1 ||
          clip.frameRate > 240)) ||
      !("hasAudio" in clip) ||
      typeof clip.hasAudio !== "boolean" ||
      !("inPoint" in clip) ||
      typeof clip.inPoint !== "number" ||
      !("outPoint" in clip) ||
      typeof clip.outPoint !== "number" ||
      !("crop" in clip) ||
      !(clip.crop === null || (typeof clip.crop === "object" && clip.crop !== null)) ||
      !("volume" in clip) ||
      typeof clip.volume !== "number" ||
      !Number.isFinite(clip.volume) ||
      clip.volume < 0 ||
      clip.volume > 1
    ) {
      throw new Error("В файле проекта есть некорректные данные клипа.");
    }

    if (ids.has(clip.id)) throw new Error("В файле проекта повторяются клипы.");
    ids.add(clip.id);
  }

  const timelineClips = clips.map((clip) => {
    const validatedClip = clip as TimelineClip;
    return { ...validatedClip, frameRate: validatedClip.frameRate ?? 30 };
  });
  const timelineError = timelineClips.length > 0 ? validateTimeline(timelineClips) : null;
  if (timelineError) throw new Error(timelineError);

  const musicTrack = "musicTrack" in document ? document.musicTrack : undefined;
  if (musicTrack !== undefined && musicTrack !== null) {
    if (
      typeof musicTrack !== "object" ||
      !("path" in musicTrack) ||
      typeof musicTrack.path !== "string" ||
      !("name" in musicTrack) ||
      typeof musicTrack.name !== "string" ||
      !("duration" in musicTrack) ||
      typeof musicTrack.duration !== "number" ||
      !("volume" in musicTrack) ||
      typeof musicTrack.volume !== "number" ||
      !("fadeIn" in musicTrack) ||
      typeof musicTrack.fadeIn !== "number" ||
      !("fadeOut" in musicTrack) ||
      typeof musicTrack.fadeOut !== "number"
    ) {
      throw new Error("В файле проекта есть некорректные данные музыкальной дорожки.");
    }
    const rawSegments =
      "segments" in musicTrack && Array.isArray(musicTrack.segments)
        ? musicTrack.segments
        : "inPoint" in musicTrack &&
            typeof musicTrack.inPoint === "number" &&
            "outPoint" in musicTrack &&
            typeof musicTrack.outPoint === "number"
          ? [{ id: "music-segment-1", inPoint: musicTrack.inPoint, outPoint: musicTrack.outPoint }]
          : null;
    if (!rawSegments) {
      throw new Error("В файле проекта есть некорректные данные музыкальной дорожки.");
    }
    const segments: MusicSegment[] = rawSegments.map((segment, index) => {
      if (
        !segment ||
        typeof segment !== "object" ||
        !("inPoint" in segment) ||
        typeof segment.inPoint !== "number" ||
        !("outPoint" in segment) ||
        typeof segment.outPoint !== "number" ||
        ("id" in segment && typeof segment.id !== "string")
      ) {
        throw new Error("В файле проекта есть некорректные данные музыкального фрагмента.");
      }
      const id =
        "id" in segment && typeof segment.id === "string"
          ? segment.id
          : `music-segment-${index + 1}`;
      return { id, inPoint: segment.inPoint, outPoint: segment.outPoint };
    });
    const validatedMusicTrack: MusicTrack = {
      path: musicTrack.path,
      name: musicTrack.name,
      duration: musicTrack.duration,
      segments,
      volume: musicTrack.volume,
      fadeIn: musicTrack.fadeIn,
      fadeOut: musicTrack.fadeOut,
    };
    const musicError = validateMusicTrack(validatedMusicTrack);
    if (musicError) throw new Error(musicError);
    return { clips: timelineClips, musicTrack: validatedMusicTrack };
  }
  return { clips: timelineClips, musicTrack: null };
}

export function parseProject(serialized: string): TimelineClip[] {
  return parseProjectDocument(serialized).clips;
}

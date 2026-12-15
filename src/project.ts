import {
  validateMusicTrack,
  validateTimeline,
  type MusicTrack,
  type MusicSegment,
  type TimelineClip,
} from "./timeline";

export interface ProjectDocument {
  version: 3;
  name: string;
  clips: TimelineClip[];
  musicTrack?: MusicTrack;
}

export interface ProjectState {
  name: string | null;
  clips: TimelineClip[];
  musicTrack: MusicTrack | null;
}

export function serializeProject(
  clips: TimelineClip[],
  musicTrack: MusicTrack | null = null,
  name = "Проект без названия",
): string {
  return JSON.stringify(
    { version: 3, name, clips, ...(musicTrack ? { musicTrack } : {}) } satisfies ProjectDocument,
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
    (document.version !== 1 && document.version !== 2 && document.version !== 3) ||
    !("clips" in document) ||
    !Array.isArray(document.clips)
  ) {
    throw new Error("Версия или формат файла проекта не поддерживается.");
  }

  const projectName =
    document.version === 3 && "name" in document && typeof document.name === "string"
      ? document.name
      : null;
  if (document.version === 3 && (!projectName || !projectName.trim())) {
    throw new Error("В файле проекта отсутствует название.");
  }

  const clips = document.clips as unknown[];
  const ids = new Set<string>();
  for (const clip of clips) {
    if (!clip || typeof clip !== "object") {
      throw new Error("В файле проекта есть некорректные данные клипа.");
    }
    const rawClip = clip as Record<string, unknown>;
    const sourceIn = document.version === 3 ? rawClip.sourceIn : rawClip.inPoint;
    const sourceOut = document.version === 3 ? rawClip.sourceOut : rawClip.outPoint;
    const speed = rawClip.speed ?? 1;
    const audioFadeIn = rawClip.audioFadeIn ?? 0;
    const audioFadeOut = rawClip.audioFadeOut ?? 0;
    if (
      typeof rawClip.id !== "string" ||
      !rawClip.id ||
      typeof rawClip.path !== "string" ||
      !rawClip.path ||
      typeof rawClip.name !== "string" ||
      typeof rawClip.duration !== "number" ||
      !Number.isFinite(rawClip.duration) ||
      rawClip.duration <= 0 ||
      typeof rawClip.width !== "number" ||
      !Number.isFinite(rawClip.width) ||
      rawClip.width <= 0 ||
      typeof rawClip.height !== "number" ||
      !Number.isFinite(rawClip.height) ||
      rawClip.height <= 0 ||
      (rawClip.frameRate !== undefined &&
        (typeof rawClip.frameRate !== "number" ||
          !Number.isFinite(rawClip.frameRate) ||
          rawClip.frameRate < 1 ||
          rawClip.frameRate > 240)) ||
      typeof rawClip.hasAudio !== "boolean" ||
      typeof sourceIn !== "number" ||
      typeof sourceOut !== "number" ||
      typeof speed !== "number" ||
      typeof audioFadeIn !== "number" ||
      typeof audioFadeOut !== "number" ||
      !(rawClip.crop === null || (typeof rawClip.crop === "object" && rawClip.crop !== null)) ||
      typeof rawClip.volume !== "number" ||
      !Number.isFinite(rawClip.volume) ||
      rawClip.volume < 0 ||
      rawClip.volume > 1
    ) {
      throw new Error("В файле проекта есть некорректные данные клипа.");
    }

    if (ids.has(rawClip.id)) throw new Error("В файле проекта повторяются клипы.");
    ids.add(rawClip.id);
  }

  const timelineClips = clips.map((clip) => {
    const rawClip = clip as Record<string, unknown>;
    return {
      id: rawClip.id as string,
      path: rawClip.path as string,
      name: rawClip.name as string,
      duration: rawClip.duration as number,
      sourceIn: (document.version === 3 ? rawClip.sourceIn : rawClip.inPoint) as number,
      sourceOut: Math.min(
        (document.version === 3 ? rawClip.sourceOut : rawClip.outPoint) as number,
        rawClip.duration as number,
      ),
      speed: (rawClip.speed ?? 1) as number,
      width: rawClip.width as number,
      height: rawClip.height as number,
      frameRate: (rawClip.frameRate ?? 30) as number,
      hasAudio: rawClip.hasAudio as boolean,
      crop: rawClip.crop as TimelineClip["crop"],
      volume: rawClip.volume as number,
      audioFadeIn: (rawClip.audioFadeIn ?? 0) as number,
      audioFadeOut: (rawClip.audioFadeOut ?? 0) as number,
      ...(rawClip.transitionIn !== undefined
        ? { transitionIn: rawClip.transitionIn as TimelineClip["transitionIn"] }
        : {}),
    };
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
    return { name: projectName, clips: timelineClips, musicTrack: validatedMusicTrack };
  }
  return { name: projectName, clips: timelineClips, musicTrack: null };
}

export function parseProject(serialized: string): TimelineClip[] {
  return parseProjectDocument(serialized).clips;
}

import { describe, expect, it } from "vitest";
import {
  clipLength,
  clampClipTrim,
  cropRectForAspect,
  clipAudioVolume,
  estimateExportSizeBytes,
  formatFileSize,
  formatTime,
  isValidCropRect,
  locateTimelinePosition,
  musicPlaybackVolume,
  musicSegmentLength,
  musicTrackDuration,
  normalizeClipTransitions,
  removeMusicSegment,
  splitClipAt,
  splitMusicSegmentAt,
  timelineClipStart,
  timelineDuration,
  trimMusicSegment,
  validateTimeline,
  validateMusicTrack,
  type MusicTrack,
  type TimelineClip,
} from "../src/timeline";
import { parseProject, parseProjectDocument, serializeProject } from "../src/project";

const clip: TimelineClip = {
  id: "clip-1",
  path: "C:\\media\\clip.mp4",
  name: "clip.mp4",
  duration: 12,
  sourceIn: 2,
  sourceOut: 8,
  speed: 1,
  width: 1920,
  height: 1080,
  frameRate: 30,
  hasAudio: true,
  crop: null,
  volume: 1,
  audioFadeIn: 0,
  audioFadeOut: 0,
};

describe("timeline helpers", () => {
  it("counts only the selected in/out range", () => {
    expect(clipLength(clip)).toBe(6);
    expect(timelineDuration([clip, { ...clip, id: "clip-2" }])).toBe(12);
  });

  it("overlaps adjacent clips by the selected transition duration", () => {
    const transitioned = [clip, { ...clip, id: "clip-2", transitionIn: "dissolve" as const }];

    expect(timelineClipStart(transitioned, 1)).toBe(5.5);
    expect(timelineDuration(transitioned)).toBe(11.5);
    expect(locateTimelinePosition(transitioned, 5.75)).toMatchObject({
      clipIndex: 0,
      sourceTime: 7.75,
      transition: {
        fromClipIndex: 0,
        toClipIndex: 1,
        duration: 0.5,
        progress: 0.5,
        fromSourceTime: 7.75,
        toSourceTime: 2.25,
        type: "dissolve",
      },
    });
    expect(locateTimelinePosition(transitioned, 6)?.clipIndex).toBe(1);
    expect(validateTimeline(transitioned)).toBeNull();
  });

  it("removes transitions when their incoming clip no longer has a valid neighbor", () => {
    const transitioned = [
      { ...clip, transitionIn: "dissolve" as const },
      { ...clip, id: "clip-2", transitionIn: "fade-black" as const },
      { ...clip, id: "clip-3" },
    ];

    expect(normalizeClipTransitions(transitioned)).toEqual([
      { ...clip, transitionIn: "none" },
      transitioned[1],
      transitioned[2],
    ]);
    expect(normalizeClipTransitions([
      transitioned[0],
      { ...transitioned[1], sourceOut: 2.4 },
    ])[1].transitionIn).toBe("none");
  });

  it("maps timeline time through clip speed without changing source boundaries", () => {
    const fastClip = { ...clip, speed: 2 };

    expect(clipLength(fastClip)).toBe(3);
    expect(locateTimelinePosition([fastClip], 1.5)?.sourceTime).toBe(5);
    expect(fastClip.sourceIn).toBe(2);
    expect(fastClip.sourceOut).toBe(8);
  });

  it("splits speed-adjusted clips and keeps audio fades on the outer edges", () => {
    const fadedClip = { ...clip, speed: 2, audioFadeIn: 0.5, audioFadeOut: 0.75 };
    const split = splitClipAt(fadedClip, 5, "clip-2");

    expect(split?.map(clipLength)).toEqual([1.5, 1.5]);
    expect(split?.[0]).toMatchObject({ sourceOut: 5, audioFadeIn: 0.5, audioFadeOut: 0 });
    expect(split?.[1]).toMatchObject({ sourceIn: 5, audioFadeIn: 0, audioFadeOut: 0.75 });
  });

  it("applies clip audio fades in timeline seconds", () => {
    const fadedClip = { ...clip, audioFadeIn: 2, audioFadeOut: 2, volume: 0.8 };

    expect(clipAudioVolume(fadedClip, 0)).toBe(0);
    expect(clipAudioVolume(fadedClip, 1)).toBeCloseTo(0.4);
    expect(clipAudioVolume(fadedClip, 3)).toBeCloseTo(0.8);
    expect(clipAudioVolume(fadedClip, 5)).toBeCloseTo(0.4);
    expect(clipAudioVolume(fadedClip, 6)).toBe(0);
  });

  it("rejects trim ranges outside the source", () => {
    expect(validateTimeline([{ ...clip, sourceOut: 13 }])).toContain("clip.mp4");
    expect(validateTimeline([{ ...clip, sourceOut: 12.001 }])).toContain("clip.mp4");
  });

  it("clamps trim edits to the source duration and minimum segment length", () => {
    expect(clampClipTrim(clip, "start", -1)).toEqual({ sourceIn: 0, sourceOut: 8 });
    expect(clampClipTrim(clip, "start", 20)).toEqual({ sourceIn: 7.9, sourceOut: 8 });
    expect(clampClipTrim(clip, "end", -1)).toEqual({ sourceIn: 2, sourceOut: 2.1 });
    expect(clampClipTrim({ ...clip, sourceOut: 12.4 }, "end", 12.4)).toEqual({
      sourceIn: 2,
      sourceOut: 12,
    });
  });

  it("creates centered crop rectangles for common aspect ratios", () => {
    expect(cropRectForAspect(1920, 1080, 16 / 9)).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    const portrait = cropRectForAspect(1920, 1080, 9 / 16);
    expect(portrait.x).toBeCloseTo(0.341796875);
    expect(portrait.y).toBe(0);
    expect(portrait.width).toBeCloseTo(0.31640625);
    expect(portrait.height).toBe(1);
  });

  it("rejects crop rectangles outside the source frame", () => {
    expect(isValidCropRect({ x: 0.9, y: 0.1, width: 0.2, height: 0.8 })).toBe(false);
    expect(validateTimeline([
      { ...clip, crop: { x: 0, y: 0, width: 1.1, height: 1 } },
    ])).toContain("кадрирования");
  });

  it("splits a clip at an interior position and preserves both source ranges", () => {
    const split = splitClipAt(clip, 5, "clip-2");

    expect(split).toEqual([
      { ...clip, sourceOut: 5 },
      { ...clip, id: "clip-2", sourceIn: 5, transitionIn: "none" },
    ]);
  });

  it("rejects split points too close to either trim edge", () => {
    expect(splitClipAt(clip, 2.1, "clip-2")).toBeNull();
    expect(splitClipAt(clip, 7.9, "clip-2")).toBeNull();
    expect(splitClipAt(clip, Number.NaN, "clip-2")).toBeNull();
  });

  it("maps timeline positions to the correct source clip and clamps the ends", () => {
    const secondClip = { ...clip, id: "clip-2", sourceIn: 4, sourceOut: 10 };
    expect(locateTimelinePosition([clip, secondClip], 6)).toEqual({
      clipIndex: 1,
      sourceTime: 4,
      timelineTime: 6,
    });
    expect(locateTimelinePosition([clip], -1)?.sourceTime).toBe(2);
    expect(locateTimelinePosition([clip], 100)?.sourceTime).toBeCloseTo(8);
    expect(locateTimelinePosition([], 0)).toBeNull();
  });

  it("validates and applies music fade curves", () => {
    const track: MusicTrack = {
      path: "C:\\media\\music.mp3",
      name: "music.mp3",
      duration: 20,
      segments: [{ id: "music-1", inPoint: 0, outPoint: 20 }],
      volume: 0.4,
      fadeIn: 2,
      fadeOut: 4,
    };
    expect(validateMusicTrack(track)).toBeNull();
    expect(musicPlaybackVolume(track, 0, 20)).toBe(0);
    expect(musicPlaybackVolume(track, 1, 20)).toBeCloseTo(0.2);
    expect(musicPlaybackVolume(track, 18, 20)).toBeCloseTo(0.2);
    expect(musicPlaybackVolume(track, 20, 20)).toBe(0);
    expect(musicPlaybackVolume(track, 0.5, 1)).toBeCloseTo(0.1);
    expect(validateMusicTrack({ ...track, fadeIn: 21 })).toContain("затухания");
    expect(
      validateMusicTrack({
        ...track,
        segments: [
          track.segments[0],
          { ...track.segments[0], inPoint: 10, outPoint: 20 },
        ],
      }),
    ).toContain("границы");
    const overlappingFades = { ...track, fadeIn: 4, fadeOut: 4 };
    expect(musicPlaybackVolume(overlappingFades, 2, 5)).toBeCloseTo(0.15);
  });

  it("trims music source ranges and keeps fades within the selection", () => {
    const track: MusicTrack = {
      path: "C:\\media\\music.mp3",
      name: "music.mp3",
      duration: 20,
      segments: [{ id: "music-1", inPoint: 0, outPoint: 20 }],
      volume: 0.4,
      fadeIn: 2,
      fadeOut: 4,
    };
    const startTrimmed = trimMusicSegment(track, "music-1", "start", 5);
    expect(startTrimmed.segments[0].inPoint).toBe(5);
    expect(startTrimmed.segments[0].outPoint).toBe(20);

    const endTrimmed = trimMusicSegment(startTrimmed, "music-1", "end", 5.5);
    expect(endTrimmed.segments[0].inPoint).toBe(5);
    expect(endTrimmed.segments[0].outPoint).toBe(5.5);
    expect(endTrimmed.fadeIn).toBe(0.5);
    expect(endTrimmed.fadeOut).toBe(0.5);
    expect(validateMusicTrack(endTrimmed)).toBeNull();
  });

  it("splits, trims, and removes music segments without losing source timing", () => {
    const track: MusicTrack = {
      path: "C:\\media\\music.mp3",
      name: "music.mp3",
      duration: 20,
      segments: [
        { id: "music-1", inPoint: 0, outPoint: 10 },
        { id: "music-2", inPoint: 10, outPoint: 20 },
      ],
      volume: 0.4,
      fadeIn: 1,
      fadeOut: 2,
    };
    const split = splitMusicSegmentAt(track, "music-1", 4, "music-3");

    expect(split?.segments).toEqual([
      { id: "music-1", inPoint: 0, outPoint: 4 },
      { id: "music-3", inPoint: 4, outPoint: 10 },
      { id: "music-2", inPoint: 10, outPoint: 20 },
    ]);
    expect(musicSegmentLength(split!.segments[1])).toBe(6);
    expect(musicTrackDuration(split!)).toBe(20);
    const withoutMiddle = removeMusicSegment(split!, "music-3");
    expect(withoutMiddle?.segments.map(({ id }) => id)).toEqual(["music-1", "music-2"]);
    expect(removeMusicSegment({ ...track, segments: [track.segments[0]] }, "music-1")).toBeNull();
    expect(splitMusicSegmentAt(track, "music-1", 0.1, "too-close")).toBeNull();
  });

  it("formats time with hours when needed", () => {
    expect(formatTime(65)).toBe("01:05");
    expect(formatTime(3661)).toBe("01:01:01");
  });

  it("estimates file size from duration and selected export settings", () => {
    const balanced = estimateExportSizeBytes(30, "1080p", "30", "balanced");
    expect(balanced).toBeGreaterThan(0);
    expect(estimateExportSizeBytes(30, "1080p", "30", "high")).toBeGreaterThan(balanced);
    expect(estimateExportSizeBytes(30, "1080p", "30", "light")).toBeLessThan(balanced);
    expect(estimateExportSizeBytes(30, "4k", "60", "balanced")).toBeGreaterThan(balanced);
    expect(estimateExportSizeBytes(60, "1080p", "source", "balanced", 30)).toBeCloseTo(
      balanced * 2,
    );
    expect(formatFileSize(1_048_576)).toBe("1 МБ");
  });

  it("round-trips an editable project and rejects unsupported project data", () => {
    const projectClip = { ...clip, volume: 0.6 };
    expect(parseProject(serializeProject([projectClip]))).toEqual([projectClip]);
    expect(
      parseProject(serializeProject([{ ...projectClip, sourceOut: 12.04 }]))[0].sourceOut,
    ).toBe(12);
    const musicTrack: MusicTrack = {
      path: "C:\\media\\music.mp3",
      name: "music.mp3",
      duration: 20,
      segments: [{ id: "music-1", inPoint: 0, outPoint: 20 }],
      volume: 0.35,
      fadeIn: 1,
      fadeOut: 2,
    };
    const serialized = serializeProject([projectClip], musicTrack, "Первый монтаж");
    expect(JSON.parse(serialized).version).toBe(3);
    expect(parseProjectDocument(serialized)).toEqual({
      name: "Первый монтаж",
      clips: [projectClip],
      musicTrack,
    });
    const transitionedProject = parseProjectDocument(
      serializeProject([
        projectClip,
        { ...projectClip, id: "clip-2", transitionIn: "fade-black" },
      ]),
    );
    expect(transitionedProject.clips[1].transitionIn).toBe("fade-black");
    expect(
      parseProjectDocument(
        JSON.stringify({
          version: 1,
          clips: [{
            ...projectClip,
            inPoint: projectClip.sourceIn,
            outPoint: projectClip.sourceOut,
          }],
          musicTrack: {
            path: musicTrack.path,
            name: musicTrack.name,
            duration: musicTrack.duration,
            inPoint: 3,
            outPoint: 17,
            volume: musicTrack.volume,
            fadeIn: musicTrack.fadeIn,
            fadeOut: musicTrack.fadeOut,
          },
        }),
      ).musicTrack?.segments,
    ).toEqual([{ id: "music-segment-1", inPoint: 3, outPoint: 17 }]);
    const legacyClip: Record<string, unknown> = {
      ...projectClip,
      inPoint: projectClip.sourceIn,
      outPoint: projectClip.sourceOut,
    };
    delete legacyClip.sourceIn;
    delete legacyClip.sourceOut;
    delete legacyClip.speed;
    delete legacyClip.audioFadeIn;
    delete legacyClip.audioFadeOut;
    delete legacyClip.frameRate;
    expect(
      parseProjectDocument(JSON.stringify({ version: 1, clips: [legacyClip] })).clips[0],
    ).toMatchObject({
      sourceIn: projectClip.sourceIn,
      sourceOut: projectClip.sourceOut,
      speed: 1,
      audioFadeIn: 0,
      audioFadeOut: 0,
      frameRate: 30,
    });
    expect(() => parseProject('{"version":3,"clips":[]}')).toThrow("название");
    expect(() => parseProject('{"version":1,"clips":[{}]}')).toThrow("некорректные данные");
    expect(validateTimeline([{ ...clip, volume: 1.1 }])).toContain("громкость");
  });
});

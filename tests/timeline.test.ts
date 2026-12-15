import { describe, expect, it } from "vitest";
import {
  clipLength,
  cropRectForAspect,
  estimateExportSizeBytes,
  formatFileSize,
  formatTime,
  isValidCropRect,
  locateTimelinePosition,
  musicPlaybackVolume,
  musicSegmentLength,
  musicTrackDuration,
  removeMusicSegment,
  snapToClipBoundary,
  splitClipAt,
  splitMusicSegmentAt,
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
  inPoint: 2,
  outPoint: 8,
  width: 1920,
  height: 1080,
  frameRate: 30,
  hasAudio: true,
  crop: null,
  volume: 1,
};

describe("timeline helpers", () => {
  it("counts only the selected in/out range", () => {
    expect(clipLength(clip)).toBe(6);
    expect(timelineDuration([clip, { ...clip, id: "clip-2" }])).toBe(12);
  });

  it("rejects trim ranges outside the source", () => {
    expect(validateTimeline([{ ...clip, outPoint: 13 }])).toContain("clip.mp4");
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
      { ...clip, outPoint: 5 },
      { ...clip, id: "clip-2", inPoint: 5 },
    ]);
  });

  it("rejects split points too close to either trim edge", () => {
    expect(splitClipAt(clip, 2.1, "clip-2")).toBeNull();
    expect(splitClipAt(clip, 7.9, "clip-2")).toBeNull();
    expect(splitClipAt(clip, Number.NaN, "clip-2")).toBeNull();
  });

  it("maps timeline positions to the correct source clip and clamps the ends", () => {
    const secondClip = { ...clip, id: "clip-2", inPoint: 4, outPoint: 10 };
    expect(locateTimelinePosition([clip, secondClip], 6)).toEqual({
      clipIndex: 1,
      sourceTime: 4,
      timelineTime: 6,
    });
    expect(locateTimelinePosition([clip], -1)?.sourceTime).toBe(2);
    expect(locateTimelinePosition([clip], 100)?.sourceTime).toBeCloseTo(8);
    expect(locateTimelinePosition([], 0)).toBeNull();
  });

  it("snaps a playhead to adjacent clip boundaries only within the tolerance", () => {
    const secondClip = { ...clip, id: "clip-2" };
    expect(snapToClipBoundary([clip, secondClip], 6.04, 0.1)).toBe(6);
    expect(snapToClipBoundary([clip, secondClip], 6.2, 0.1)).toBe(6.2);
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
    const standard = estimateExportSizeBytes(30, "1080p", "30", "standard");
    expect(standard).toBeGreaterThan(0);
    expect(estimateExportSizeBytes(30, "1080p", "30", "high")).toBeGreaterThan(standard);
    expect(estimateExportSizeBytes(30, "4k", "60", "standard")).toBeGreaterThan(standard);
    expect(estimateExportSizeBytes(60, "1080p", "source", "standard", 30)).toBeCloseTo(
      standard * 2,
    );
    expect(formatFileSize(1_048_576)).toBe("1 МБ");
  });

  it("round-trips an editable project and rejects unsupported project data", () => {
    const projectClip = { ...clip, volume: 0.6 };
    expect(parseProject(serializeProject([projectClip]))).toEqual([projectClip]);
    const musicTrack: MusicTrack = {
      path: "C:\\media\\music.mp3",
      name: "music.mp3",
      duration: 20,
      segments: [{ id: "music-1", inPoint: 0, outPoint: 20 }],
      volume: 0.35,
      fadeIn: 1,
      fadeOut: 2,
    };
    const serialized = serializeProject([projectClip], musicTrack);
    expect(JSON.parse(serialized).version).toBe(2);
    expect(parseProjectDocument(serialized)).toEqual({
      clips: [projectClip],
      musicTrack,
    });
    expect(
      parseProjectDocument(
        JSON.stringify({
          version: 1,
          clips: [projectClip],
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
    const legacyClip = { ...projectClip };
    delete (legacyClip as Partial<TimelineClip>).frameRate;
    expect(parseProject(JSON.stringify({ version: 1, clips: [legacyClip] }))[0].frameRate).toBe(
      30,
    );
    expect(() => parseProject('{"version":3,"clips":[]}')).toThrow("не поддерживается");
    expect(() => parseProject('{"version":1,"clips":[{}]}')).toThrow("некорректные данные");
    expect(validateTimeline([{ ...clip, volume: 1.1 }])).toContain("громкость");
  });
});

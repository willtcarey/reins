import { afterEach, describe, expect, test } from "bun:test";
import { FileViewerVideo } from "../../../components/file-viewer/file-viewer-video.js";
import { FileViewerAudio } from "../../../components/file-viewer/file-viewer-audio.js";

async function mount<T extends FileViewerVideo | FileViewerAudio>(viewer: T, filename: string): Promise<T> {
  viewer.src = `/api/files/content?path=${filename}`;
  viewer.downloadUrl = `/api/files/content?path=${filename}&download=1`;
  viewer.filename = filename;
  document.body.append(viewer);
  await viewer.updateComplete;
  return viewer;
}

afterEach(() => document.body.replaceChildren());

describe("file-viewer-video", () => {
  test("plays the file inline, controls shown, loading only its metadata first", async () => {
    const viewer = await mount(new FileViewerVideo(), "demo.mp4");

    const video = viewer.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("/api/files/content?path=demo.mp4");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
  });

  test("offers the file to download when the browser cannot play it", async () => {
    const viewer = await mount(new FileViewerVideo(), "demo.mkv");

    viewer.querySelector("video")!.dispatchEvent(new Event("error"));
    await viewer.updateComplete;

    expect(viewer.querySelector("video")).toBeNull();
    expect(viewer.textContent).toContain("can't play");
    expect(viewer.querySelector("a")?.getAttribute("href")).toBe("/api/files/content?path=demo.mkv&download=1");
  });

  test("tries again for another file", async () => {
    const viewer = await mount(new FileViewerVideo(), "demo.mkv");
    viewer.querySelector("video")!.dispatchEvent(new Event("error"));
    await viewer.updateComplete;

    viewer.src = "/api/files/content?path=other.mp4";
    await viewer.updateComplete;

    expect(viewer.querySelector("video")?.getAttribute("src")).toBe("/api/files/content?path=other.mp4");
  });
});

describe("file-viewer-audio", () => {
  test("plays the file inline under its name", async () => {
    const viewer = await mount(new FileViewerAudio(), "tone.mp3");

    const audio = viewer.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("/api/files/content?path=tone.mp3");
    expect(audio.hasAttribute("controls")).toBe(true);
    expect(audio.getAttribute("preload")).toBe("metadata");
    expect(viewer.textContent).toContain("tone.mp3");
  });

  test("offers the file to download when the browser cannot play it", async () => {
    const viewer = await mount(new FileViewerAudio(), "tone.flac");

    viewer.querySelector("audio")!.dispatchEvent(new Event("error"));
    await viewer.updateComplete;

    expect(viewer.querySelector("audio")).toBeNull();
    expect(viewer.querySelector("a")?.getAttribute("href")).toBe("/api/files/content?path=tone.flac&download=1");
  });
});

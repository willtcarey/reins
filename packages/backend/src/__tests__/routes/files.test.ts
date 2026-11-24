import { describe, test, expect, beforeEach } from "bun:test";
import { readFileSync, writeFileSync, mkdirSync, symlinkSync } from "fs";
import { join } from "path";
import { useTestDb } from "../helpers/test-db.js";
import { makeRequest } from "../helpers/request.js";
import { createAppState, useLoopbackState } from "../helpers/app-state.js";
import { useTestRepo, commitFile, git } from "../helpers/test-repo.js";
import { buildRouter } from "../../routes/index.js";
import { MAX_RANGE_BYTES } from "../../routes/files.js";
import { SEEDED_NODE_ID } from "../helpers/loopback-node.js";
import { getDb } from "../../app-globals.js";
import { findSource, setNodeRemoved } from "../../node-store.js";
import { createProject } from "../project-fixture.js";
import { createSession } from "../session-fixture.js";

function onePixelPng(): Uint8Array {
  const fileBytes = readFileSync(join(import.meta.dir, "..", "fixtures", "one-pixel.png"));
  const bytes = new Uint8Array(new ArrayBuffer(fileBytes.byteLength));
  bytes.set(fileBytes);
  return bytes;
}

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));

/** The first bytes of small files ffmpeg wrote, enough for libmagic to tell their type. */
const MEDIA_PREFIXES = {
  mp4: "000000206674797069736f6d0000020069736f6d69736f32617663316d70343100000008667265650000a3216d646174",
  mov: "000000146674797071742020000002007174202000000008776964650000a3216d646174",
  m4a: "0000001c667479704d344120000002004d34412069736f6d69736f320000000866726565000066c46d646174",
  mp3: "49443304000000000023545353450000000f0000034c61766636322e31322e3130300000000000000000000000fffb40c0",
  wav: "52494646de09040057415645666d7420100000000100010044ac000088580100020010004c4953541a000000494e464f",
  // libmagic cannot tell an Ogg Theora/VP8 video from its first bytes.
  ogv: "4f67675300020000000000000000f1f854f70000000051d6ac00011a4f56503830010100014000f000000100000100",
  mkv: "1a45dfa3a34286810142f7810142f2810442f381084282886d6174726f736b614287810442858102185380670100",
} as const;

const bytesOf = async (res: Response): Promise<Uint8Array> => new Uint8Array(await res.arrayBuffer());

/** A video file of `size` bytes: an MP4 header, then a pattern that tells each byte's offset. */
function videoBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size).map((_, i) => i % 251);
  bytes.set(fromHex(MEDIA_PREFIXES.mp4));
  return bytes;
}

describe("node file routes", () => {
  let state: ReturnType<typeof createAppState>;
  let router: ReturnType<typeof buildRouter>;

  useTestDb();
  const repo = useTestRepo();
  const loopback = useLoopbackState();

  /** A node file route for the test repo on the seeded node. */
  const nodeFiles = (route: string, query = "", { nodeId = SEEDED_NODE_ID, root }: { nodeId?: string; root?: string } = {}) =>
    `/api/nodes/${nodeId}/files${route}?root=${encodeURIComponent(root ?? repo.dir)}${query && `&${query}`}`;

  beforeEach(() => {
    state = loopback.state;
    router = buildRouter();
  });

  test("reads a directory no session works in, without keeping a source for it", async () => {
    writeFileSync(join(repo.dir, "notes.txt"), "loose");

    const listed = await router.handle(makeRequest("GET", nodeFiles("")), state);
    const read = await router.handle(makeRequest("GET", nodeFiles("/content", "path=notes.txt")), state);

    expect(await listed!.json()).toEqual({ files: ["README.md", "notes.txt"] });
    expect(await read!.text()).toBe("loose");
    expect(findSource(SEEDED_NODE_ID, repo.dir)).toBeNull();
  });

  test("with the node offline, answers 503 rather than an empty directory or not found", async () => {
    const offline = createAppState();
    for (const [route, query] of [["", ""], ["/tree", "path=."], ["/content", "path=README.md"], ["/content", "path=README.md&ref=main"]] as const) {
      const res = await router.handle(makeRequest("GET", nodeFiles(route, query)), offline);
      expect(res!.status).toBe(503);
      expect(await res!.json()).toEqual({ error: "Node not connected" });
    }
    offline.nodes.close();
  });

  test("an unknown or removed node is a 404, a missing or relative root a 400", async () => {
    getDb().exec("INSERT INTO nodes (id, name) VALUES ('gone', 'Gone')");
    setNodeRemoved("gone", new Date().toISOString());
    const status = async (path: string) => (await router.handle(makeRequest("GET", path), state))!.status;

    expect(await status(nodeFiles("/tree", "", { nodeId: "missing" }))).toBe(404);
    expect(await status(nodeFiles("/content", "path=README.md", { nodeId: "missing" }))).toBe(404);
    expect(await status(nodeFiles("/tree", "", { nodeId: "gone" }))).toBe(404);
    expect(await status(`/api/nodes/${SEEDED_NODE_ID}/files/tree`)).toBe(400);
    expect(await status(nodeFiles("/tree", "", { root: "relative/dir" }))).toBe(400);
  });

  // ---- GET /files (listing) ------------------------------------------------

  describe("GET /api/nodes/:nodeId/files", () => {
    test("returns tracked files", async () => {
      // README.md is committed by the test repo helper
      const res = await router.handle(
        makeRequest("GET", nodeFiles("")),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.files).toContain("README.md");
    });

    test("includes untracked non-ignored files", async () => {
      writeFileSync(join(repo.dir, "new-file.ts"), "export {}");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("")),
        state,
      );
      const body = await res!.json();
      expect(body.files).toContain("new-file.ts");
    });

    test("excludes gitignored files", async () => {
      await commitFile(repo.dir, ".gitignore", "ignored.log\n", "add gitignore");
      writeFileSync(join(repo.dir, "ignored.log"), "secret");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("")),
        state,
      );
      const body = await res!.json();
      expect(body.files).not.toContain("ignored.log");
      expect(body.files).toContain(".gitignore");
    });

    test("includes files in subdirectories", async () => {
      mkdirSync(join(repo.dir, "src"), { recursive: true });
      await commitFile(repo.dir, "src/index.ts", "console.log('hi')", "add src");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("")),
        state,
      );
      const body = await res!.json();
      expect(body.files).toContain("src/index.ts");
    });

    test("returns sorted deduplicated list", async () => {
      writeFileSync(join(repo.dir, "b.txt"), "b");
      writeFileSync(join(repo.dir, "a.txt"), "a");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("")),
        state,
      );
      const body = await res!.json();
      const sorted = [...body.files].toSorted();
      expect(body.files).toEqual(sorted);
    });
  });

  // ---- GET /files/content --------------------------------------------------

  describe("GET /api/nodes/:nodeId/files/content", () => {
    test("returns file content from working tree", async () => {
      writeFileSync(join(repo.dir, "test.txt"), "hello world");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=test.txt`)),
        state,
      );
      expect(res!.status).toBe(200);
      const content = await res!.text();
      expect(content).toBe("hello world");
    });

    test("says how each file is served: as text, as an inline preview, or as a binary file to download", async () => {
      writeFileSync(join(repo.dir, "notes.txt"), "hello");
      writeFileSync(join(repo.dir, "config.json"), "{}");
      writeFileSync(join(repo.dir, "empty.bin"), "");
      writeFileSync(join(repo.dir, "pixel.png"), onePixelPng());
      writeFileSync(join(repo.dir, "data.bin"), new Uint8Array([0x00, 0x01, 0xfe, 0xff]));
      const kind = async (query: string) => (await router.handle(makeRequest("GET", nodeFiles("/content", query)), state))!.headers.get("X-Reins-Content-Kind");

      expect(await kind("path=notes.txt")).toBe("text");
      expect(await kind("path=config.json")).toBe("text");
      expect(await kind("path=empty.bin")).toBe("text");
      expect(await kind("path=pixel.png")).toBe("preview");
      expect(await kind("path=data.bin")).toBe("binary");
      // A download names the file's kind too, whatever its body.
      expect(await kind("path=data.bin&download=1")).toBe("binary");
    });

    test("previews video and audio, as the MIME types browsers play", async () => {
      const files = {
        "clip.mp4": [MEDIA_PREFIXES.mp4, "video/mp4"],
        "clip.m4v": [MEDIA_PREFIXES.mp4, "video/mp4"],
        "clip.mov": [MEDIA_PREFIXES.mov, "video/quicktime"],
        "clip.ogv": [MEDIA_PREFIXES.ogv, "video/ogg"],
        "clip.mkv": [MEDIA_PREFIXES.mkv, "video/x-matroska"],
        "song.mp3": [MEDIA_PREFIXES.mp3, "audio/mpeg"],
        "song.m4a": [MEDIA_PREFIXES.m4a, "audio/mp4"],
        "song.wav": [MEDIA_PREFIXES.wav, "audio/wav"],
      } as const;
      for (const [name, [hex]] of Object.entries(files)) writeFileSync(join(repo.dir, name), fromHex(hex));

      for (const [name, [, mimeType]] of Object.entries(files)) {
        const res = await router.handle(makeRequest("GET", nodeFiles("/content", `path=${name}`)), state);
        expect({ name, kind: res!.headers.get("X-Reins-Content-Kind"), type: res!.headers.get("Content-Type") })
          .toEqual({ name, kind: "preview", type: mimeType });
      }
    });

    test("returns a working-tree file longer than the bytes sniffed for its type whole", async () => {
      const text = Array.from({ length: 5000 }, (_, i) => `line ${i}\n`).join("");
      writeFileSync(join(repo.dir, "long.txt"), text);

      const res = await router.handle(makeRequest("GET", nodeFiles("/content", `path=long.txt`)), state);
      expect(res!.headers.get("Content-Length")).toBe(String(text.length));
      expect(await res!.text()).toBe(text);
    });

    test("returns 400 when path param is missing", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content")),
        state,
      );
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error).toContain("path");
    });

    test("returns 400 for path traversal with ..", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=../../../etc/passwd`)),
        state,
      );
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error).toContain("traversal");
    });

    test("returns 400 for an absolute path outside the root", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=/etc/passwd`)),
        state,
      );
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error).toContain("traversal");
    });

    test("returns 404 for nonexistent file", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=nonexistent.txt`)),
        state,
      );
      expect(res!.status).toBe(404);
    });

    test("reads file from git ref when ref is a different branch", async () => {
      const proc = Bun.spawn(["git", "checkout", "-b", "feature/file-test"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc.exited;
      await commitFile(repo.dir, "branch-file.txt", "branch content", "Add branch file");
      const proc2 = Bun.spawn(["git", "checkout", "main"], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc2.exited;

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=branch-file.txt&ref=feature/file-test`)),
        state,
      );
      expect(res!.status).toBe(200);
      const content = await res!.text();
      expect(content).toBe("branch content");
    });

    test("reads from working tree when ref matches current branch", async () => {
      await commitFile(repo.dir, "wt-file.txt", "committed", "Add file");
      writeFileSync(join(repo.dir, "wt-file.txt"), "uncommitted changes");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=wt-file.txt&ref=main`)),
        state,
      );
      expect(res!.status).toBe(200);
      const content = await res!.text();
      expect(content).toBe("uncommitted changes");
    });

    test("reads nested file paths", async () => {
      mkdirSync(join(repo.dir, "subdir"), { recursive: true });
      writeFileSync(join(repo.dir, "subdir", "nested.txt"), "nested content");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=subdir/nested.txt`)),
        state,
      );
      expect(res!.status).toBe(200);
      const content = await res!.text();
      expect(content).toBe("nested content");
    });

    test("serves working-tree image previews inline with uncorrupted bytes", async () => {
      const bytes = onePixelPng();
      mkdirSync(join(repo.dir, "assets"), { recursive: true });
      writeFileSync(join(repo.dir, "assets", "pixel.png"), bytes);

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=assets%2Fpixel.png`)),
        state,
      );

      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toBe("image/png");
      expect(res!.headers.get("Content-Disposition")).toBeNull();
      const body = new Uint8Array(await res!.arrayBuffer());
      expect([...body]).toEqual([...bytes]);
    });

    test("serves git-ref image previews inline with uncorrupted bytes", async () => {
      const bytes = onePixelPng();
      await git(repo.dir, ["checkout", "-b", "feature/image-preview"]);
      mkdirSync(join(repo.dir, "assets"), { recursive: true });
      writeFileSync(join(repo.dir, "assets", "pixel.png"), bytes);
      await git(repo.dir, ["add", "assets/pixel.png"]);
      await git(repo.dir, ["commit", "-m", "Add preview image"]);
      await git(repo.dir, ["checkout", "main"]);

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=assets%2Fpixel.png&ref=feature%2Fimage-preview`)),
        state,
      );

      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toBe("image/png");
      expect(res!.headers.get("Content-Disposition")).toBeNull();
      const body = new Uint8Array(await res!.arrayBuffer());
      expect([...body]).toEqual([...bytes]);
    });

    test("non-download working-tree binary content returns a placeholder instead of bytes", async () => {
      const bytes = Buffer.alloc(2 * 1024 * 1024);
      bytes[1024] = 0xff;
      writeFileSync(join(repo.dir, "large.bin"), bytes);

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=large.bin`)),
        state,
      );

      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(res!.headers.get("X-Reins-Content-Kind")).toBe("binary");
      expect(res!.headers.get("Content-Disposition")).toBeNull();
      const body = await res!.text();
      expect(body).toContain("Binary file (2.0 MB)");
      expect(body.length).toBeLessThan(100);
    });

    test("non-download git-ref binary content returns a placeholder instead of bytes", async () => {
      const bytes = Buffer.alloc(2 * 1024 * 1024);
      bytes[1024] = 0xff;
      await git(repo.dir, ["checkout", "-b", "feature/binary-preview"]);
      writeFileSync(join(repo.dir, "artifact.bin"), bytes);
      await git(repo.dir, ["add", "artifact.bin"]);
      await git(repo.dir, ["commit", "-m", "Add binary artifact"]);
      await git(repo.dir, ["checkout", "main"]);

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=artifact.bin&ref=feature%2Fbinary-preview`)),
        state,
      );

      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(res!.headers.get("Content-Disposition")).toBeNull();
      const body = await res!.text();
      expect(body).toContain("Binary file (2.0 MB)");
      expect(body.length).toBeLessThan(100);
    });

    // ---- Range requests ----------------------------------------------------

    describe("with a Range header", () => {
      const SIZE = 20_000;
      const bytes = videoBytes(SIZE);
      const get = (query: string, range?: string) =>
        router.handle(makeRequest(nodeFiles("/content", query), range ? { headers: { Range: range } } : {}), state).then((res) => res!);

      beforeEach(() => writeFileSync(join(repo.dir, "clip.mp4"), bytes));

      test("a whole file says ranges can be asked for", async () => {
        const res = await get("path=clip.mp4");

        expect(res.status).toBe(200);
        expect(res.headers.get("Accept-Ranges")).toBe("bytes");
        expect(res.headers.get("Content-Length")).toBe(String(SIZE));
      });

      test("answers the bytes asked for as partial content, as Safari asks before it plays a video", async () => {
        const res = await get("path=clip.mp4", "bytes=0-1");

        expect(res.status).toBe(206);
        expect(Object.fromEntries(["Content-Range", "Content-Length", "Content-Type", "Accept-Ranges", "X-Reins-Content-Kind", "Cache-Control"]
          .map((name) => [name, res.headers.get(name)]))).toEqual({
          "Content-Range": `bytes 0-1/${SIZE}`,
          "Content-Length": "2",
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "X-Reins-Content-Kind": "preview",
          "Cache-Control": "no-cache, no-store",
        });
        expect(await bytesOf(res)).toEqual(bytes.slice(0, 2));
      });

      test("an open-ended range, a suffix, and an end beyond the file", async () => {
        for (const [range, start, end] of [["bytes=15000-", 15_000, SIZE - 1], ["bytes=-100", SIZE - 100, SIZE - 1], ["bytes=19990-30000", 19_990, SIZE - 1]] as const) {
          const res = await get("path=clip.mp4", range);
          expect(res.status).toBe(206);
          expect(res.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${SIZE}`);
          expect(res.headers.get("Content-Length")).toBe(String(end - start + 1));
          expect(await bytesOf(res)).toEqual(bytes.slice(start, end + 1));
        }
      });

      test("a long range is answered in part, with its length, as players then ask for the rest", async () => {
        const large = videoBytes(MAX_RANGE_BYTES + 1000);
        writeFileSync(join(repo.dir, "large.mp4"), large);

        const res = await get("path=large.mp4", "bytes=500-");

        expect(res.status).toBe(206);
        expect(res.headers.get("Content-Range")).toBe(`bytes 500-${500 + MAX_RANGE_BYTES - 1}/${large.length}`);
        expect(res.headers.get("Content-Length")).toBe(String(MAX_RANGE_BYTES));
        expect(await bytesOf(res)).toEqual(large.slice(500, 500 + MAX_RANGE_BYTES));
      });

      test("a range starting beyond the file cannot be satisfied", async () => {
        const res = await get("path=clip.mp4", `bytes=${SIZE}-`);

        expect(res.status).toBe(416);
        expect(res.headers.get("Content-Range")).toBe(`bytes */${SIZE}`);
      });

      test("a malformed header, or several ranges, get the whole file", async () => {
        for (const range of ["bytes=abc", "bytes=0-1,5-9"]) {
          const res = await get("path=clip.mp4", range);
          expect(res.status).toBe(200);
          expect(res.headers.get("Content-Range")).toBeNull();
          expect(await bytesOf(res)).toEqual(bytes);
        }
      });

      test("a download gets its range too", async () => {
        const res = await get("path=clip.mp4&download=1", "bytes=100-199");

        expect(res.status).toBe(206);
        expect(res.headers.get("Content-Disposition")).toContain("clip.mp4");
        expect(await bytesOf(res)).toEqual(bytes.slice(100, 200));
      });

      test("a file at a git ref is sent whole, without offering ranges", async () => {
        await git(repo.dir, ["checkout", "-b", "feature/video"]);
        await git(repo.dir, ["add", "clip.mp4"]);
        await git(repo.dir, ["commit", "-m", "Add video"]);
        await git(repo.dir, ["checkout", "main"]);

        const res = await get("path=clip.mp4&ref=feature%2Fvideo", "bytes=0-1");

        expect(res.status).toBe(200);
        expect(res.headers.get("Accept-Ranges")).toBeNull();
        expect(res.headers.get("Content-Type")).toBe("video/mp4");
        expect(await bytesOf(res)).toEqual(bytes);
      });
    });

    // ---- Download mode tests -----------------------------------------------

    test("download=1 sets Content-Disposition attachment header", async () => {
      writeFileSync(join(repo.dir, "report.csv"), "a,b,c");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=report.csv&download=1`)),
        state,
      );
      expect(res!.status).toBe(200);
      const cd = res!.headers.get("Content-Disposition");
      expect(cd).toContain("attachment");
      expect(cd).toContain("report.csv");
    });

    test("download=1 returns binary content that preserves bytes", async () => {
      const bytes = new Uint8Array([0x00, 0x01, 0xfe, 0xff]);
      writeFileSync(join(repo.dir, "data.bin"), bytes);

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=data.bin&download=1`)),
        state,
      );
      expect(res!.status).toBe(200);
      const buf = new Uint8Array(await res!.arrayBuffer());
      expect(buf).toEqual(bytes);
    });

    test("download=1 sets content-based Content-Type", async () => {
      writeFileSync(join(repo.dir, "style.json"), "{}");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=style.json&download=1`)),
        state,
      );
      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toContain("application/json");
    });

    test("non-download request does not set Content-Disposition", async () => {
      writeFileSync(join(repo.dir, "plain.txt"), "hello");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=plain.txt`)),
        state,
      );
      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Disposition")).toBeNull();
    });

    test("download=1 from a git ref branch returns binary content", async () => {
      const bytes = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
      const proc = Bun.spawn(["git", "checkout", "-b", "feature/dl-test"], {
        cwd: repo.dir, stdout: "pipe", stderr: "pipe",
      });
      await proc.exited;
      writeFileSync(join(repo.dir, "artifact.bin"), bytes);
      const proc2 = Bun.spawn(["git", "add", "."], { cwd: repo.dir, stdout: "pipe", stderr: "pipe" });
      await proc2.exited;
      const proc3 = Bun.spawn(["git", "commit", "-m", "Add artifact"], {
        cwd: repo.dir, stdout: "pipe", stderr: "pipe",
      });
      await proc3.exited;
      const proc4 = Bun.spawn(["git", "checkout", "main"], {
        cwd: repo.dir, stdout: "pipe", stderr: "pipe",
      });
      await proc4.exited;

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/content", `path=artifact.bin&ref=feature/dl-test&download=1`)),
        state,
      );
      expect(res!.status).toBe(200);
      const buf = new Uint8Array(await res!.arrayBuffer());
      expect(buf).toEqual(bytes);
      expect(res!.headers.get("Content-Disposition")).toContain("artifact.bin");
    });
  });

  // ---- GET /files/tree (directory listing) ---------------------------------

  describe("GET /api/nodes/:nodeId/files/tree", () => {
    test("returns entries for project root", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=.`)),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      expect(body.entries).toBeArray();
      // README.md is committed by the test repo helper
      const names = body.entries.map((e: any) => e.name);
      expect(names).toContain("README.md");
    });

    test("returns entries for a subdirectory", async () => {
      mkdirSync(join(repo.dir, "src"), { recursive: true });
      writeFileSync(join(repo.dir, "src/index.ts"), "console.log('hi')");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=src`)),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      const names = body.entries.map((e: any) => e.name);
      expect(names).toContain("index.ts");
    });

    test("entries have correct type for files and directories; symlinks are not listed", async () => {
      mkdirSync(join(repo.dir, "lib"), { recursive: true });
      writeFileSync(join(repo.dir, "lib/util.ts"), "export {}");
      symlinkSync(join(repo.dir, "lib"), join(repo.dir, "lib-link"));

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=.`)),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      const libEntry = body.entries.find((e: any) => e.name === "lib");
      const readmeEntry = body.entries.find((e: any) => e.name === "README.md");
      expect(libEntry.type).toBe("directory");
      expect(readmeEntry.type).toBe("file");
      expect(body.entries.some((e: any) => e.name === "lib-link")).toBe(false);
    });

    test("entries only have name and type fields", async () => {
      writeFileSync(join(repo.dir, "hello.txt"), "hello world");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=.`)),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      const fileEntry = body.entries.find((e: any) => e.name === "hello.txt");
      expect(Object.keys(fileEntry).toSorted()).toEqual(["name", "type"]);
    });

    test("directories sort before files", async () => {
      mkdirSync(join(repo.dir, "aaa-dir"), { recursive: true });
      writeFileSync(join(repo.dir, "aaa-file.txt"), "content");

      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=.`)),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      const dirs = body.entries.filter((e: any) => e.type === "directory");
      const files = body.entries.filter((e: any) => e.type === "file");
      // All directories should come before all files
      const lastDirIndex = body.entries.lastIndexOf(dirs[dirs.length - 1]);
      const firstFileIndex = body.entries.indexOf(files[0]);
      expect(lastDirIndex).toBeLessThan(firstFileIndex);
    });

    test("returns 400 for path traversal with ..", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=../../../etc`)),
        state,
      );
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error).toContain("traversal");
    });

    test("returns 400 for an absolute path outside the root", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=/etc`)),
        state,
      );
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error).toContain("traversal");
    });

    test("returns 404 for nonexistent directory", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree", `path=no-such-dir`)),
        state,
      );
      expect(res!.status).toBe(404);
    });

    test("defaults to root when no path param given", async () => {
      const res = await router.handle(
        makeRequest("GET", nodeFiles("/tree")),
        state,
      );
      expect(res!.status).toBe(200);
      const body = await res!.json();
      const names = body.entries.map((e: any) => e.name);
      expect(names).toContain("README.md");
    });
  });

  describe("GET /api/sessions/:sessionId/files/content", () => {
    test("reads the session's checkout at a git ref, for the diff views", async () => {
      await git(repo.dir, ["checkout", "-b", "feature/session-ref"]);
      await commitFile(repo.dir, "on-branch.txt", "branch content", "Add branch file");
      await git(repo.dir, ["checkout", "main"]);
      const sessionId = createSession("viewed", createProject("Test Project", repo.dir).id, { agentRuntimeType: "pi" }).id;

      const res = await router.handle(makeRequest("GET", `/api/sessions/${sessionId}/files/content?path=on-branch.txt&ref=feature%2Fsession-ref`), state);

      expect(res!.status).toBe(200);
      expect(await res!.text()).toBe("branch content");
    });

    test("answers a range of the session's working tree", async () => {
      writeFileSync(join(repo.dir, "clip.mp4"), videoBytes(10_000));
      const sessionId = createSession("viewed", createProject("Test Project", repo.dir).id, { agentRuntimeType: "pi" }).id;

      const res = await router.handle(makeRequest(`/api/sessions/${sessionId}/files/content?path=clip.mp4`, { headers: { Range: "bytes=0-1" } }), state);

      expect(res!.status).toBe(206);
      expect(res!.headers.get("Content-Range")).toBe("bytes 0-1/10000");
    });
  });
});

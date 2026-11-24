import { basename } from "node:path";
import { detectMimeTypeFromBytes, mediaMimeType } from "../mime.js";
import { fileKind, normalizeWorkspaceFilePath, type FileSystem, type ReadFile, type WorkspaceFile } from "./file-system.js";

/** Bytes read to detect a file's MIME type. */
const MIME_SNIFF_BYTES = 8192;

/** The checkout's working tree, read through its node (`fs.read`). */
export class WorkingTreeFileSystem implements FileSystem {
  constructor(
    private readonly root: string,
    private readonly read: ReadFile,
  ) {}

  async openFile(filePath: string): Promise<WorkspaceFile> {
    const relativePath = normalizeWorkspaceFilePath(this.root, filePath);
    const { size, body } = await this.read(relativePath, { maxBytes: MIME_SNIFF_BYTES });
    const prefix = new Uint8Array(await new Response(body).arrayBuffer());
    const filename = basename(relativePath);
    const mimeType = mediaMimeType(filename, await detectMimeTypeFromBytes(prefix));
    return {
      filename,
      mimeType,
      size,
      kind: fileKind(mimeType, size),
      openBody: () => this.lazyStream(relativePath, {}),
      openRange: (start, end) => this.lazyStream(relativePath, { offset: start, maxBytes: end - start + 1 }),
    };
  }

  /** Read from the node only once the caller sends the content. */
  private lazyStream(path: string, range: { offset?: number; maxBytes?: number }): ReadableStream<Uint8Array> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      start: async () => { reader = (await this.read(path, range)).body.getReader(); },
      async pull(controller) {
        const next = await reader!.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() { await reader?.cancel().catch(() => undefined); },
    });
  }
}

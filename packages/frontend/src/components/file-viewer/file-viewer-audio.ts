import { LitElement, html, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { unplayableMedia } from "./file-viewer-media-fallback.js";

/** Plays an audio file from the content route, under its name. */
@customElement("file-viewer-audio")
export class FileViewerAudio extends LitElement {
  override createRenderRoot() {
    return this;
  }

  @property() src = "";
  @property() downloadUrl = "";
  @property() filename = "";

  @state() private unplayable = false;

  override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("src")) this.unplayable = false;
  }

  override render() {
    if (this.unplayable) return unplayableMedia(this.filename, this.downloadUrl);
    return html`
      <div class="flex-1 overflow-auto min-h-0 flex flex-col items-center justify-center gap-3 p-6">
        <div class="max-w-full truncate font-mono text-sm text-zinc-300">${this.filename}</div>
        <audio
          src=${this.src}
          controls
          preload="metadata"
          aria-label=${this.filename}
          class="w-full max-w-md"
          @error=${() => { this.unplayable = true; }}
        ></audio>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "file-viewer-audio": FileViewerAudio;
  }
}

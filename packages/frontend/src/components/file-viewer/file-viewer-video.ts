import { LitElement, html, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { unplayableMedia } from "./file-viewer-media-fallback.js";

/** Plays a video file from the content route, which answers the Range requests the player makes. */
@customElement("file-viewer-video")
export class FileViewerVideo extends LitElement {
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
      <div class="flex-1 overflow-auto min-h-0 flex items-center justify-center p-6 bg-zinc-900/50">
        <video
          src=${this.src}
          controls
          playsinline
          preload="metadata"
          aria-label=${this.filename}
          class="max-w-full max-h-full bg-black"
          @error=${() => { this.unplayable = true; }}
        ></video>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "file-viewer-video": FileViewerVideo;
  }
}

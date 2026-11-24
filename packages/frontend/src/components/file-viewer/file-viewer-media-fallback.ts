import { html } from "lit";

/** Shown in place of a player whose file the browser cannot play (e.g. `.mkv`, or HEVC in Firefox). */
export function unplayableMedia(filename: string, downloadUrl: string) {
  return html`
    <div class="flex-1 overflow-auto min-h-0 flex items-center justify-center p-6">
      <div class="text-center text-sm text-zinc-500">
        This browser can't play ${filename}.
        ${downloadUrl ? html`<a class="text-blue-400 hover:underline" href=${downloadUrl} download=${filename}>Download</a>` : ""}
      </div>
    </div>
  `;
}

/**
 * Settings → Notifications (docs/features/notifications.md): this page's "Turn on notifications" (a tap, which
 * iOS requires to ask permission), the devices that turned them on (rename, on/off, Send test, remove) and a
 * switch for each event.
 */

import type { NotificationDevice as DeviceView } from "@backend/notifications/notification-store.js";
import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { StoreController } from "../../controllers/store-controller.js";
import { NOTIFICATION_EVENTS, type NotificationsStore } from "../../models/stores/notifications-store.js";
import { confirmDialog } from "../../ui/confirm-dialog.js";
import { inputDialog } from "../../ui/input-dialog.js";
import { showToast } from "../../ui/toast.js";

const KIND_LABELS: Record<DeviceView["kind"], string> = { webpush: "Web Push", tauri: "Desktop app" };

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function toggle(on: boolean, label: string, change: () => void) {
  return html`<button
    type="button"
    role="switch"
    aria-checked=${on ? "true" : "false"}
    title=${label}
    class="relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors ${on ? "bg-blue-600" : "bg-zinc-600"}"
    @click=${change}
  ><span class="sr-only">${label}</span><span class="inline-block h-3 w-3 rounded-full bg-white transition-transform ${on ? "translate-x-3.5" : "translate-x-0.5"}" aria-hidden="true"></span></button>`;
}

@customElement("settings-notifications-section")
export class SettingsNotificationsSection extends LitElement {
  override createRenderRoot() {
    return this;
  }

  private storeController = new StoreController<NotificationsStore>(this);

  @property({ attribute: false })
  set store(store: NotificationsStore | null) {
    this.storeController.store = store;
  }

  get store(): NotificationsStore | null {
    return this.storeController.store;
  }

  private async run(failure: string, work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      showToast(`${failure}: ${message(error)}`, "error");
    }
  }

  private turnOn(store: NotificationsStore) {
    void this.run("Could not turn notifications on", async () => {
      await store.turnOn();
      showToast("Notifications are on for this device", "success");
    });
  }

  private sendTest(store: NotificationsStore, device: DeviceView) {
    void this.run("Could not send a test", async () => {
      const { delivered } = await store.test(device.id);
      if (delivered) showToast(`Sent a test to ${device.name}`, "success");
      else showToast(device.kind === "tauri" ? `${device.name} is not running: the desktop app shows notifications only while it runs` : `${device.name} could not be reached: turn notifications on there again`, "error");
    });
  }

  private renameDevice(store: NotificationsStore, device: DeviceView) {
    void inputDialog({
      heading: `Rename ${device.name}`,
      label: "Name",
      value: device.name,
      required: true,
      maxLength: 100,
      save: (name) => store.rename(device.id, name),
    });
  }

  private async removeDevice(store: NotificationsStore, device: DeviceView) {
    const confirmed = await confirmDialog({
      title: `Remove ${device.name}?`,
      message: "It gets no more notifications. Turn notifications on there again to add it back.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (confirmed) await this.run("Could not remove the device", () => store.remove(device.id));
  }

  private renderThisDevice(store: NotificationsStore) {
    const { platform } = store.device;
    const current = store.current;
    if (!store.canTurnOn) {
      return html`<p class="text-xs text-zinc-400">Notifications are on for this device (${current?.name}).</p>`;
    }
    if (platform.unavailable) return html`<p class="text-xs text-zinc-400">${platform.unavailable}</p>`;
    return html`
      <div class="flex items-center gap-3">
        <button
          type="button"
          class="cursor-pointer rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          ?disabled=${store.turningOn}
          @click=${() => this.turnOn(store)}
        >${current ? "Turn on notifications again" : "Turn on notifications"}</button>
        <span class="text-[11px] text-zinc-500">${current
          ? "The browser dropped this device's subscription."
          : "On this device, as it is used now."}</span>
      </div>
    `;
  }

  private renderDevice(store: NotificationsStore, device: DeviceView) {
    const here = device.id === store.device.deviceId;
    const action = "cursor-pointer text-[10px] text-zinc-400 transition-colors hover:text-zinc-200";
    return html`
      <li class="flex items-center gap-3 px-4 py-2.5">
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm ${device.enabled ? "text-zinc-200" : "text-zinc-500"}">${device.name}${here ? html` <span class="text-[10px] text-zinc-500">(this device)</span>` : nothing}</span>
          <span class="block text-[11px] text-zinc-500">${KIND_LABELS[device.kind]}${device.subscribed ? "" : " · not subscribed: turn notifications on there again"}</span>
        </span>
        <button type="button" class=${action} @click=${() => this.sendTest(store, device)} title="Send a notification to this device now">Send test</button>
        <button type="button" class=${action} @click=${() => this.renameDevice(store, device)}>Rename</button>
        <button type="button" class="cursor-pointer text-[10px] text-red-400 transition-colors hover:text-red-300" @click=${() => void this.removeDevice(store, device)}>Remove</button>
        ${toggle(device.enabled, `Notify ${device.name}`, () => void this.run("Could not change the device", () => store.setEnabled(device.id, !device.enabled)))}
      </li>
    `;
  }

  override render() {
    const store = this.store;
    if (!store) return nothing;
    if (!store.loaded) return html`<div class="py-4 text-xs text-zinc-500">Loading notifications...</div>`;
    return html`
      <div class="space-y-8">
        <section>
          <h2 class="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-400">This device</h2>
          ${this.renderThisDevice(store)}
        </section>
        <section>
          <h2 class="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-400">Devices</h2>
          <p class="mb-3 text-[11px] text-zinc-500">While you use Reins on one of them, none is notified.</p>
          ${store.devices.length === 0
            ? html`<p class="text-xs text-zinc-500">No device has turned notifications on.</p>`
            : html`<ul class="divide-y divide-zinc-800 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/25" aria-label="Notification devices">
              ${repeat(store.devices, (device) => device.id, (device) => this.renderDevice(store, device))}
            </ul>`}
        </section>
        <section>
          <h2 class="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-400">Events</h2>
          <ul class="divide-y divide-zinc-800 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/25" aria-label="Notification events">
            ${NOTIFICATION_EVENTS.map(({ key, label, description }) => html`
              <li class="flex items-center gap-3 px-4 py-2.5">
                <span class="min-w-0 flex-1">
                  <span class="block text-sm text-zinc-200">${label}</span>
                  <span class="block text-[11px] text-zinc-500">${description}</span>
                </span>
                ${toggle(store.events[key], label, () => void this.run("Could not save the setting", () => store.setEvent(key, !store.events[key])))}
              </li>
            `)}
          </ul>
        </section>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "settings-notifications-section": SettingsNotificationsSection;
  }
}

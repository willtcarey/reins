/**
 * The devices that turned notifications on (docs/dev/notifications.md *Devices and the outbox*): registered,
 * renamed, turned off and on, given a new push subscription, removed.
 */

import type { PushSubscriptionInfo } from "./web-push.js";
import { createDevice, deleteDevice, deviceView, getDevice, listDevices, updateDevice, type DeviceKind, type NotificationDevice } from "./notification-store.js";

export class DeviceNotFoundError extends Error {
  constructor() {
    super("Device not found");
  }
}

/** A registration or change the device's kind does not allow, or a blank name. */
export class InvalidDeviceError extends Error {}

export interface RegisterDevice {
  name: string;
  kind: DeviceKind;
  /** A `webpush` device's, which it must have; a `tauri` device has none. */
  subscription?: PushSubscriptionInfo;
  /** The page origin it registers from: its VAPID subject (`Notifications`). */
  origin: string | null;
}

export interface DeviceChanges {
  name?: string;
  enabled?: boolean;
  /** A `webpush` device's new subscription (it turned notifications on again), with the origin it came from. */
  subscription?: { subscription: PushSubscriptionInfo; origin: string | null };
}

export class NotificationDevices {
  list(): NotificationDevice[] {
    return listDevices().map(deviceView);
  }

  /** Throws `InvalidDeviceError` for a blank name and a subscription its kind does not have. */
  register({ name, kind, subscription, origin }: RegisterDevice): NotificationDevice {
    const trimmed = requiredName(name);
    if ((kind === "webpush") !== (subscription !== undefined)) {
      throw new InvalidDeviceError(kind === "webpush" ? "A webpush device needs its push subscription" : "A tauri device has no push subscription");
    }
    return deviceView(createDevice({ name: trimmed, kind, subscription: subscription ?? null, origin }));
  }

  /** Throws `DeviceNotFoundError`, and `InvalidDeviceError` as `register` does. */
  update(id: string, { name, enabled, subscription }: DeviceChanges): NotificationDevice {
    const device = getDevice(id);
    if (!device) throw new DeviceNotFoundError();
    if (subscription && device.kind !== "webpush") throw new InvalidDeviceError("A tauri device has no push subscription");
    const updated = updateDevice(id, {
      ...(name === undefined ? {} : { name: requiredName(name) }),
      ...(enabled === undefined ? {} : { enabled }),
      ...subscription,
    });
    if (!updated) throw new DeviceNotFoundError();
    return deviceView(updated);
  }

  /** Throws `DeviceNotFoundError`. */
  remove(id: string): void {
    if (!deleteDevice(id)) throw new DeviceNotFoundError();
  }
}

function requiredName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new InvalidDeviceError("A device needs a name");
  return trimmed;
}

/**
 * The browser's routes for what the server names elsewhere: a notification's url (docs/dev/notifications.md),
 * a session's `url` for scripts and extensions.
 */

/** The route that shows a session (`#/session/<id>`, frontend routing/app-router.ts). */
export function sessionUrl(sessionId: string): string {
  return `/#/session/${encodeURIComponent(sessionId)}`;
}

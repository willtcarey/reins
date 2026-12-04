import type { ReactiveController, ReactiveControllerHost } from "lit";
import { getLastHash, parseHash, saveHash, splitModalHash, withModalHash } from "../routing/app-router.js";
import type { Route } from "../routing/router.js";

interface AppRouteControllerOptions {
  onRouteChange?: (route: Route) => void;
}

/** Adapts browser hash changes to Lit's reactive lifecycle. */
export class AppRouteController implements ReactiveController {
  private connected = false;
  private readonly onRouteChange: (route: Route) => void;
  /** The URL last applied, apart, and its route. */
  private applied: { main: string; modal: string | null; route: Route } | null = null;

  constructor(
    private readonly host: ReactiveControllerHost,
    options: AppRouteControllerOptions,
  ) {
    this.onRouteChange = options.onRouteChange ?? (() => {});
    host.addController(this);
  }

  connect(): void {
    if (this.connected) return;
    this.connected = true;
    this.applyInitialRoute();
    window.addEventListener("hashchange", this.handleHashChange);
  }

  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    window.removeEventListener("hashchange", this.handleHashChange);
  }

  hostDisconnected(): void { this.disconnect(); }

  applyRoute(route: Route): void {
    this.onRouteChange(route);
    this.host.requestUpdate();
  }

  private applyInitialRoute(): void {
    const route = parseHash();
    if (route.name === "empty") {
      const lastHash = getLastHash();
      if (lastHash) {
        history.replaceState(history.state ?? null, "", withModalHash(lastHash, splitModalHash(location.hash).modal));
        this.applyLocation();
        return;
      }
    }
    this.applyLocation(route);
  }

  /**
   * Applies the URL. Only the modal changing keeps the main area's route object, so its view is not opened again
   * under the modal; the same URL told again is an open of the page shown, which a new route object is.
   */
  private applyLocation(route?: Route): void {
    const { main, modal } = splitModalHash(location.hash);
    const previous = this.applied;
    const kept = previous && previous.main === main && previous.modal !== modal ? previous.route : null;
    const applied = kept ?? route ?? parseHash();
    this.applied = { main, modal, route: applied };
    this.applyRoute(applied);
  }

  private handleHashChange = () => {
    saveHash(splitModalHash(location.hash).main);
    this.applyLocation();
  };
}

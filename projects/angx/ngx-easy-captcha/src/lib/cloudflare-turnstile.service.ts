import { Observable, ReplaySubject, Subject } from 'rxjs';
import { DynamicScripts } from './enums/dynamic-scripts-enum';
import type { ICaptchaError } from './interfaces/captcha-error';
import type { ScriptLoaderService } from './script-loader.service';

declare const turnstile: {
  render(
    container: string | HTMLElement,
    options: {
      sitekey: string;
      callback?: (token: string) => void;
      'error-callback'?: (code: string) => void;
      'expired-callback'?: () => void;
      'timeout-callback'?: () => void;
    },
  ): string | undefined;
  remove(widgetId: string): void;
  reset(widgetId?: string): void;
};

/**
 * Cloudflare Turnstile token source.
 *
 * Not decorated with `@Injectable`: it is constructed by
 * `NgxEasyCaptchaService` once the provider has been resolved.
 */
export class CloudFlareTurnstileService {
  /**
   * `ReplaySubject(1)` rather than `BehaviorSubject('')`, so subscribers only
   * ever see a real token. The old seed value made every subscriber fire once
   * with an empty string before the captcha had resolved.
   */
  private readonly token = new ReplaySubject<string>(1);

  /**
   * Errors travel on their own channel. Pushing them through `token.error()`
   * terminated the stream permanently, so a single expired or failed challenge
   * left the service unable to ever issue another token.
   */
  private readonly errors = new Subject<ICaptchaError>();

  private readonly widgetIds: string[] = [];

  /**
   * Set by `destroy`. The script load is asynchronous, so without this a
   * component torn down while the script was still in flight went on to
   * render widgets afterwards - into containers nothing would ever tear down,
   * and after `window.turnstile` had already been cleaned up.
   */
  private destroyed = false;

  constructor(
    private readonly elementIdPrefix: string,
    private readonly scriptLoader: ScriptLoaderService,
    private readonly siteKey: string,
  ) {
    void this.initialize();
  }

  get $(): Observable<string> {
    return this.token.asObservable();
  }

  get errors$(): Observable<ICaptchaError> {
    return this.errors.asObservable();
  }

  /** Resets the rendered widgets so the user can solve a new challenge. */
  refresh(): void {
    if (this.destroyed || typeof turnstile === 'undefined') {
      return;
    }
    for (const widgetId of this.widgetIds) {
      // Turnstile throws on a widget id it no longer knows, which would stop
      // the remaining widgets on the page from being reset.
      try {
        turnstile.reset(widgetId);
      } catch {
        // The widget is already gone; nothing left to reset.
      }
    }
  }

  /**
   * Removes this consumer's widgets and releases its claim on the script. The
   * tag and the `window.turnstile` global survive while another consumer still
   * needs them.
   */
  destroy(): void {
    this.destroyed = true;
    if (typeof turnstile !== 'undefined') {
      for (const widgetId of this.widgetIds) {
        // Angular can take the host element down before this runs, and
        // Turnstile then throws for an unknown widget id. Unguarded, that
        // threw out of `ngOnDestroy` and skipped the rest of the teardown, so
        // the script tag and its reference count leaked for the page's life.
        try {
          turnstile.remove(widgetId);
        } catch {
          // Already removed along with its container.
        }
      }
    }
    this.widgetIds.length = 0;
    this.scriptLoader.release(DynamicScripts.CloudFlareTurnstile);
    this.scriptLoader.removeWindowTraces('turnstile', DynamicScripts.CloudFlareTurnstile);
    this.token.complete();
    this.errors.complete();
  }

  private async initialize(): Promise<void> {
    const [result] = await this.scriptLoader.load(this.siteKey, DynamicScripts.CloudFlareTurnstile);
    if (this.destroyed) {
      return;
    }
    if (!result?.loaded) {
      // There is no captcha to load while rendering on the server, and that is
      // not a failure the application should hear about.
      if (this.scriptLoader.isBrowser) {
        this.errors.next({
          code: 'script-load-failed',
          message: `ngx-easy-captcha: Turnstile script ${result?.status ?? 'could not be loaded'}.`,
        });
      }
      return;
    }
    this.render();
  }

  private render(): void {
    if (this.destroyed) {
      return;
    }

    if (typeof turnstile === 'undefined') {
      this.errors.next({
        code: 'turnstile-unavailable',
        message: 'ngx-easy-captcha: the Turnstile script loaded but window.turnstile is missing.',
      });
      return;
    }

    const hosts = document.querySelectorAll<HTMLElement>(
      `[id^="${CSS.escape(this.elementIdPrefix)}"]`,
    );
    if (hosts.length === 0) {
      this.errors.next({
        code: 'no-container',
        message:
          `ngx-easy-captcha: no element found with an id starting with "${this.elementIdPrefix}". ` +
          `Add a container such as <div id="${this.elementIdPrefix}-signin"></div>.`,
      });
      return;
    }

    // Deliberately not wrapped in `turnstile.ready()`. That helper is for code
    // running *before* api.js has loaded; called afterwards it logs a warning
    // and never invokes the callback, so no widget was ever rendered. We only
    // get here from the script's own load event, so Turnstile is ready.
    hosts.forEach((host) => {
      // `render` throws synchronously for a malformed site key or a container
      // it refuses. Unguarded, that rejected the floating promise behind
      // `initialize` as an unhandled rejection the application could not see,
      // and abandoned every remaining host on the page.
      try {
        this.renderInto(host);
      } catch (error: unknown) {
        this.errors.next({
          code: 'render-failed',
          message: `ngx-easy-captcha: Turnstile could not render a widget - ${String(error)}`,
        });
      }
    });
  }

  /**
   * Renders one widget. Takes the element itself rather than rebuilding a
   * selector from its id, which broke for ids needing CSS escaping.
   */
  private renderInto(host: HTMLElement): void {
    const widgetId = turnstile.render(host, {
      sitekey: this.siteKey,
      callback: (token: string) => {
        if (token && !this.destroyed) {
          this.token.next(token);
        }
      },
      'error-callback': (code: string) => {
        if (!this.destroyed) {
          this.errors.next({ code, message: `ngx-easy-captcha: Turnstile error ${code}.` });
        }
      },
      // A Turnstile token is only valid for a few minutes. Resetting on expiry
      // keeps a long-lived form from submitting a stale token.
      'expired-callback': () => {
        if (this.destroyed) {
          return;
        }
        this.errors.next({
          code: 'expired',
          message: 'ngx-easy-captcha: Turnstile token expired.',
        });
        if (widgetId) {
          try {
            turnstile.reset(widgetId);
          } catch {
            // The widget is gone; the expiry no longer matters.
          }
        }
      },
    });
    if (widgetId) {
      this.widgetIds.push(widgetId);
    }
  }
}

import { Observable, ReplaySubject, Subject } from 'rxjs';
import { DynamicScripts } from './enums/dynamic-scripts-enum';
import { ElementSelectorType } from './enums/element-selector-type';
import type { ICaptchaError } from './interfaces/captcha-error';
import type { IElementSelector } from './interfaces/scripts';
import type { ScriptLoaderService } from './script-loader.service';

declare const grecaptcha: {
  ready(callback: () => void): void;
  execute(siteKey: string, options: { action: string }): Promise<string>;
};

/**
 * Google reCAPTCHA v3 token source.
 *
 * Not decorated with `@Injectable`: it is constructed by
 * `NgxEasyCaptchaService` once the provider has been resolved.
 */
export class GoogleRecaptchaService {
  /**
   * `ReplaySubject(1)` rather than `BehaviorSubject('')`, so subscribers only
   * ever see a real token. The old seed value made every subscriber fire once
   * with an empty string before the captcha had resolved.
   */
  private readonly token = new ReplaySubject<string>(1);

  /**
   * Errors travel on their own channel. Pushing them through `token.error()`
   * terminated the stream permanently, so one failed challenge left the
   * service unable to ever issue another token.
   */
  private readonly errors = new Subject<ICaptchaError>();

  /**
   * Set by `destroy`. The script load is asynchronous, so without this a
   * component torn down while the script was still in flight had its token
   * request run anyway, which re-created the floating badge `destroy` had
   * just removed.
   */
  private destroyed = false;

  /** Whether the script finished loading, so `refresh` can report honestly. */
  private ready = false;

  constructor(
    private readonly action: string,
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

  /**
   * Requests a fresh token. reCAPTCHA v3 tokens are single-use and expire
   * after two minutes, so call this immediately before submitting.
   *
   * Called before the script is ready this is a no-op: `initialize` requests
   * the first token as soon as the script loads, so one is on its way. It used
   * to report that the script had loaded without `grecaptcha`, which was both
   * wrong and alarming on a form submitted straight after page load.
   */
  refresh(): void {
    if (this.destroyed) {
      return;
    }
    if (!this.ready) {
      return;
    }
    this.execute();
  }

  /**
   * Releases this consumer's claim on the script. The tag, the floating badge
   * and `window.grecaptcha` are only removed once no other consumer still
   * needs them.
   */
  destroy(): void {
    this.destroyed = true;
    this.scriptLoader.release(DynamicScripts.GoogleRecaptcha, {
      name: 'grecaptcha-badge',
      type: ElementSelectorType.Class,
    } satisfies IElementSelector);
    // Leaving these behind made a later instance - or a switch to Turnstile
    // and back - believe reCAPTCHA was already loaded and ready when its
    // script tag had in fact been removed.
    this.scriptLoader.removeWindowTraces('grecaptcha', DynamicScripts.GoogleRecaptcha);
    this.scriptLoader.removeWindowTraces('___grecaptcha_cfg', DynamicScripts.GoogleRecaptcha);
    this.token.complete();
    this.errors.complete();
  }

  private async initialize(): Promise<void> {
    const [result] = await this.scriptLoader.load(this.siteKey, DynamicScripts.GoogleRecaptcha);
    if (this.destroyed) {
      return;
    }
    if (!result?.loaded) {
      // There is no captcha to load while rendering on the server, and that is
      // not a failure the application should hear about.
      if (this.scriptLoader.isBrowser) {
        this.errors.next({
          code: 'script-load-failed',
          message: `ngx-easy-captcha: reCAPTCHA script ${result?.status ?? 'could not be loaded'}.`,
        });
      }
      return;
    }
    this.ready = true;
    this.execute();
  }

  private execute(): void {
    if (this.destroyed) {
      return;
    }

    if (typeof grecaptcha === 'undefined') {
      this.errors.next({
        code: 'recaptcha-unavailable',
        message: 'ngx-easy-captcha: the reCAPTCHA script loaded but window.grecaptcha is missing.',
      });
      return;
    }

    // Unlike Turnstile's `ready`, `grecaptcha.ready` is documented for use
    // after the script has loaded and fires immediately in that case.
    grecaptcha.ready(() => {
      // The callback is asynchronous, so the component may be gone by now.
      if (this.destroyed) {
        return;
      }
      // `execute` throws synchronously for a bad site key - the most common
      // misconfiguration there is - so a `.catch()` alone never saw it: the
      // error escaped as an uncaught exception and never reached `errors$`.
      try {
        grecaptcha
          .execute(this.siteKey, { action: this.action })
          .then((token) => {
            if (token && !this.destroyed) {
              this.token.next(token);
            }
          })
          .catch((error: unknown) => this.reportExecuteFailure(error));
      } catch (error: unknown) {
        this.reportExecuteFailure(error);
      }
    });
  }

  private reportExecuteFailure(error: unknown): void {
    if (this.destroyed) {
      return;
    }
    this.errors.next({
      code: 'execute-failed',
      message: `ngx-easy-captcha: reCAPTCHA execute failed - ${String(error)}`,
    });
  }
}

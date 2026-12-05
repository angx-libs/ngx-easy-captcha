import { isPlatformBrowser } from '@angular/common';
import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { DynamicScripts } from './enums/dynamic-scripts-enum';
import { ElementSelectorType } from './enums/element-selector-type';
import type { IScriptLoaderResponse } from './interfaces/script-loader-response';
import type { IElementSelector, IScript } from './interfaces/scripts';
import { SITE_KEY_PLACEHOLDER, createScriptStore } from './script-store';

/** Per-script bookkeeping. */
interface ScriptState {
  definition: IScript;
  /** How many live consumers depend on this script. */
  refCount: number;
  /** Shared across concurrent callers so only one tag is ever injected. */
  request?: Promise<IScriptLoaderResponse>;
  element?: HTMLScriptElement;
  /**
   * The site key the tag was injected with, kept only for scripts that carry
   * the key in their URL, so a second consumer asking for a different key is
   * told about it instead of silently receiving the first consumer's script.
   */
  siteKey?: string;
}

@Injectable({
  providedIn: 'root',
})
export class ScriptLoaderService {
  /**
   * Whether this platform can host injected scripts at all. Consumers read it
   * to tell "there is no document" apart from a genuine load failure, so
   * server-side rendering does not surface a captcha error to the application.
   */
  readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  /**
   * Own copy of the definitions, so substituting a site key can never leak
   * into another consumer.
   */
  private readonly states = new Map<string, ScriptState>(
    createScriptStore().map((definition) => [definition.name, { definition, refCount: 0 }]),
  );

  /**
   * Injects each named script, substituting `siteKey` into its URL, and
   * registers the caller as a dependent.
   *
   * Always resolves - check `loaded` on each response instead of catching.
   * Every successful `load` must be paired with a `release`, or the script
   * tag will outlive its consumers.
   */
  load(siteKey: string, ...names: string[]): Promise<IScriptLoaderResponse[]> {
    return Promise.all(names.map((name) => this.loadScript(name, siteKey)));
  }

  loadScript(name: string, siteKey: string): Promise<IScriptLoaderResponse> {
    const state = this.states.get(name);
    if (!state) {
      return Promise.resolve({ script: name, loaded: false, status: 'Unknown script' });
    }

    // Resolving rather than hanging matters most during server-side
    // rendering, where there is no document to append a tag to.
    if (!this.isBrowser) {
      return Promise.resolve({ script: name, loaded: false, status: 'Not a browser' });
    }

    // Only one tag per script can exist, so a script that carries its site key
    // in its own URL (reCAPTCHA's `render=`) cannot serve two different keys.
    // Say so rather than handing back a script registered to someone else's
    // key, which fails later inside the provider with an opaque message.
    // Turnstile is unaffected: its key is passed when the widget is rendered,
    // so several keys on one page keep sharing a single tag.
    if (
      state.request &&
      state.siteKey !== undefined &&
      state.siteKey !== siteKey &&
      state.definition.src.includes(SITE_KEY_PLACEHOLDER)
    ) {
      return Promise.resolve({
        script: name,
        loaded: false,
        status: 'Already loaded with a different site key',
      });
    }

    state.refCount++;

    if (state.request) {
      return state.request;
    }

    state.siteKey = siteKey;
    state.request = new Promise<IScriptLoaderResponse>((resolve) => {
      const element = document.createElement('script');
      element.id = state.definition.id ?? '';
      element.type = 'text/javascript';
      element.src = state.definition.src.replace(
        SITE_KEY_PLACEHOLDER,
        encodeURIComponent(siteKey),
      );
      // A dynamically injected script is async by default and ignores `defer`
      // entirely, so `defer` is only honoured when async is switched off.
      element.async = state.definition.async ?? true;
      if (!element.async) {
        element.defer = state.definition.defer ?? false;
      }
      element.onload = () => {
        state.definition.loaded = true;
        resolve({ script: name, loaded: true, status: 'Loaded' });
      };
      element.onerror = () => {
        // Clear the cached request so a later consumer can retry, and take the
        // dead tag with it - leaving it behind meant a retry added a second
        // tag and `release` only ever removed the newest one.
        state.request = undefined;
        state.siteKey = undefined;
        element.remove();
        if (state.element === element) {
          state.element = undefined;
        }
        resolve({ script: name, loaded: false, status: 'Failed to load' });
      };

      state.element = element;
      document.head.appendChild(element);
    });

    return state.request;
  }

  /**
   * Drops one consumer's claim on a script. The tag and any extra elements are
   * only removed once the last consumer has released it - otherwise a page
   * with two captcha-protected forms would tear down the shared script as soon
   * as the first form was destroyed.
   */
  release(name: DynamicScripts, ...elementSelectors: IElementSelector[]): void {
    const state = this.states.get(name);
    if (!this.isBrowser || !state) {
      return;
    }

    state.refCount = Math.max(0, state.refCount - 1);
    if (state.refCount > 0) {
      return;
    }

    state.element?.remove();
    state.element = undefined;
    state.request = undefined;
    state.siteKey = undefined;
    state.definition.loaded = false;

    for (const selector of elementSelectors) {
      if (selector.type === ElementSelectorType.Id) {
        document.getElementById(selector.name)?.remove();
      } else {
        // `getElementsByClassName` is live: removing while iterating forward
        // skips elements, so take a static snapshot first.
        for (const element of Array.from(document.getElementsByClassName(selector.name))) {
          element.remove();
        }
      }
    }
  }

  /** True while at least one consumer still depends on `name`. */
  isInUse(name: DynamicScripts): boolean {
    return (this.states.get(name)?.refCount ?? 0) > 0;
  }

  /**
   * Deletes a global the provider's script left on `window`.
   *
   * Refuses while a script registered under that global is still in use, so a
   * page with two captcha-protected forms cannot have the global deleted out
   * from under the surviving form when the first one is destroyed.
   */
  removeWindowTraces(name: string, ...guardedBy: DynamicScripts[]): void {
    if (!this.isBrowser || guardedBy.some((script) => this.isInUse(script))) {
      return;
    }
    delete (window as unknown as Record<string, unknown>)[name];
  }
}

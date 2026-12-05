import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudFlareTurnstileService } from './cloudflare-turnstile.service';
import { DynamicScripts } from './enums/dynamic-scripts-enum';
import { GoogleRecaptchaService } from './google-recaptcha.service';
import type { ICaptchaError } from './interfaces/captcha-error';
import type { IScriptLoaderResponse } from './interfaces/script-loader-response';
import type { ScriptLoaderService } from './script-loader.service';

/** A loader whose `load` the test settles by hand. */
function createLoader(options: { isBrowser?: boolean } = {}) {
  let settle!: (response: IScriptLoaderResponse) => void;
  const pending = new Promise<IScriptLoaderResponse>((resolve) => {
    settle = resolve;
  });

  const loader = {
    isBrowser: options.isBrowser ?? true,
    load: vi.fn(() => pending.then((response) => [response])),
    release: vi.fn(),
    isInUse: vi.fn(() => false),
    removeWindowTraces: vi.fn(),
  };

  return {
    loader: loader as unknown as ScriptLoaderService,
    spies: loader,
    loaded: () => settle({ script: 'x', loaded: true, status: 'Loaded' }),
    failed: (status = 'Failed to load') => settle({ script: 'x', loaded: false, status }),
    /** Lets the service's `await` and the promise chain behind it run. */
    flush: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  };
}

describe('CloudFlareTurnstileService', () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  let render: ReturnType<typeof vi.fn>;
  let remove: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    render = vi.fn(() => 'widget-1');
    remove = vi.fn();
    globals['turnstile'] = { render, remove, reset: vi.fn() };
    const host = document.createElement('div');
    host.id = 'captcha-signin';
    document.body.appendChild(host);
  });

  afterEach(() => {
    delete globals['turnstile'];
    document.getElementById('captcha-signin')?.remove();
  });

  it('renders a widget once the script has loaded', async () => {
    const harness = createLoader();
    new CloudFlareTurnstileService('captcha', harness.loader, 'site-key');

    harness.loaded();
    await harness.flush();

    expect(render).toHaveBeenCalledTimes(1);
  });

  it('does not render a widget when destroyed while the script is still loading', async () => {
    const harness = createLoader();
    const service = new CloudFlareTurnstileService('captcha', harness.loader, 'site-key');

    service.destroy();
    harness.loaded();
    await harness.flush();

    // The widget used to appear after teardown, in a container nothing would
    // ever remove, and after window.turnstile had been cleaned up.
    expect(render).not.toHaveBeenCalled();
  });

  it('finishes tearing down even when Turnstile rejects the widget id', async () => {
    const harness = createLoader();
    const service = new CloudFlareTurnstileService('captcha', harness.loader, 'site-key');
    harness.loaded();
    await harness.flush();

    remove.mockImplementation(() => {
      throw new Error('Invalid widget ID');
    });

    expect(() => service.destroy()).not.toThrow();
    // Previously the throw escaped ngOnDestroy and the script tag plus its
    // reference count leaked for the rest of the page's life.
    expect(harness.spies.release).toHaveBeenCalledWith(DynamicScripts.CloudFlareTurnstile);
  });

  it('reports a synchronous render failure and still tries the other hosts', async () => {
    const second = document.createElement('div');
    second.id = 'captcha-signup';
    document.body.appendChild(second);
    render.mockImplementationOnce(() => {
      throw new Error('invalid sitekey');
    });

    const harness = createLoader();
    const service = new CloudFlareTurnstileService('captcha', harness.loader, 'bad-key');
    const errors: ICaptchaError[] = [];
    service.errors$.subscribe((error) => errors.push(error));

    harness.loaded();
    await harness.flush();

    // The throw used to escape as an unhandled rejection the application could
    // not observe, and abandoned every remaining host.
    expect(errors.map((error) => error.code)).toEqual(['render-failed']);
    expect(render).toHaveBeenCalledTimes(2);

    second.remove();
  });

  it('keeps the window global while another consumer still needs the script', () => {
    const harness = createLoader();
    const service = new CloudFlareTurnstileService('captcha', harness.loader, 'site-key');

    service.destroy();

    // The loader itself decides, so the guard cannot be bypassed by a caller.
    expect(harness.spies.removeWindowTraces).toHaveBeenCalledWith(
      'turnstile',
      DynamicScripts.CloudFlareTurnstile,
    );
  });

  it('stays quiet when there is no browser to load a script into', async () => {
    const harness = createLoader({ isBrowser: false });
    const service = new CloudFlareTurnstileService('captcha', harness.loader, 'site-key');
    const errors: ICaptchaError[] = [];
    service.errors$.subscribe((error) => errors.push(error));

    harness.failed('Not a browser');
    await harness.flush();

    expect(errors).toEqual([]);
  });

  it('reports a genuine load failure in a browser', async () => {
    const harness = createLoader();
    const service = new CloudFlareTurnstileService('captcha', harness.loader, 'site-key');
    const errors: ICaptchaError[] = [];
    service.errors$.subscribe((error) => errors.push(error));

    harness.failed();
    await harness.flush();

    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('script-load-failed');
  });
});

describe('GoogleRecaptchaService', () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  let execute: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    execute = vi.fn(() => Promise.resolve('token-1'));
    globals['grecaptcha'] = { ready: (callback: () => void) => callback(), execute };
  });

  afterEach(() => {
    delete globals['grecaptcha'];
    delete globals['___grecaptcha_cfg'];
  });

  it('requests a token once the script has loaded', async () => {
    const harness = createLoader();
    const service = new GoogleRecaptchaService('login', harness.loader, 'site-key');
    const tokens: string[] = [];
    service.$.subscribe((token) => tokens.push(token));

    harness.loaded();
    await harness.flush();

    expect(execute).toHaveBeenCalledWith('site-key', { action: 'login' });
    expect(tokens).toEqual(['token-1']);
  });

  it('does not request a token when destroyed while the script is still loading', async () => {
    const harness = createLoader();
    const service = new GoogleRecaptchaService('login', harness.loader, 'site-key');

    service.destroy();
    harness.loaded();
    await harness.flush();

    // Executing after teardown re-created the floating badge destroy() had
    // just removed.
    expect(execute).not.toHaveBeenCalled();
  });

  it('reports a synchronous execute failure instead of throwing past the caller', async () => {
    execute.mockImplementation(() => {
      // What grecaptcha really does for an unknown site key.
      throw new Error('Invalid site key or not loaded in api.js: BAD_KEY');
    });

    const harness = createLoader();
    const service = new GoogleRecaptchaService('login', harness.loader, 'BAD_KEY');
    const errors: ICaptchaError[] = [];
    service.errors$.subscribe((error) => errors.push(error));

    harness.loaded();
    await harness.flush();

    // A `.catch()` alone never saw this: the error escaped as an uncaught
    // exception, so an app watching errors$ was told nothing at all.
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('execute-failed');
    expect(errors[0].message).toContain('Invalid site key');
  });

  it('clears the reCAPTCHA globals on teardown', () => {
    const harness = createLoader();
    const service = new GoogleRecaptchaService('login', harness.loader, 'site-key');

    service.destroy();

    // Left behind, these made a later instance believe reCAPTCHA was ready
    // when its script tag had been removed.
    expect(harness.spies.removeWindowTraces).toHaveBeenCalledWith(
      'grecaptcha',
      DynamicScripts.GoogleRecaptcha,
    );
    expect(harness.spies.removeWindowTraces).toHaveBeenCalledWith(
      '___grecaptcha_cfg',
      DynamicScripts.GoogleRecaptcha,
    );
  });

  it('does not report a bogus error when refresh runs before the script is ready', async () => {
    const harness = createLoader();
    const service = new GoogleRecaptchaService('login', harness.loader, 'site-key');
    const errors: ICaptchaError[] = [];
    service.errors$.subscribe((error) => errors.push(error));

    service.refresh();

    // It used to claim "the script loaded but window.grecaptcha is missing".
    expect(errors).toEqual([]);

    harness.loaded();
    await harness.flush();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('issues a fresh token for each refresh after loading', async () => {
    const harness = createLoader();
    const service = new GoogleRecaptchaService('login', harness.loader, 'site-key');
    harness.loaded();
    await harness.flush();

    service.refresh();
    await harness.flush();

    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('stays quiet when there is no browser to load a script into', async () => {
    const harness = createLoader({ isBrowser: false });
    const service = new GoogleRecaptchaService('login', harness.loader, 'site-key');
    const errors: ICaptchaError[] = [];
    service.errors$.subscribe((error) => errors.push(error));

    harness.failed('Not a browser');
    await harness.flush();

    expect(errors).toEqual([]);
  });
});

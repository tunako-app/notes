import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AppName } from '@tunako/contracts';
import { Apps, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

/**
 * Calls to the other apps' APIs with the caller's own token, so what the person may not do there, Notes cannot do
 * for them. A disabled or unreachable app answers `null`: the matching command disappears, the page still works.
 */
@Injectable()
export class Peers {
  private readonly log = new Logger('Peers');
  constructor(
    private readonly apps: Apps,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  enabled(app: AppName): boolean {
    return this.apps.isEnabled(app);
  }

  async call<T>(
    app: AppName,
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T | null } | null> {
    if (!this.enabled(app)) return null;
    try {
      const res = await fetch(`${this.cfg.appUrls[app]}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as T) : null };
    } catch (err) {
      this.log.warn(`${app} ${method} ${path} failed: ${(err as Error).message}`);
      return null;
    }
  }

  /** The raw answer, for bytes (a Drive download, a multipart upload). Null when the app is off or unreachable. */
  async raw(app: AppName, token: string, path: string, init: RequestInit = {}): Promise<Response | null> {
    if (!this.enabled(app)) return null;
    try {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);
      return await fetch(`${this.cfg.appUrls[app]}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      this.log.warn(`${app} ${path} failed: ${(err as Error).message}`);
      return null;
    }
  }
}

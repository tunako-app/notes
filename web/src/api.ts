import { ApiError, useApi, useConfig } from '@tunako/react';
import { useCallback, useMemo } from 'react';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Notes' own API with the user's token: JSON in, JSON out, `ApiError` on a non-2xx answer. */
export function useNotes() {
  const api = useApi('notes');
  return useMemo(() => {
    const call = async <T>(method: Method, path: string, body?: unknown): Promise<T> => {
      const res = await api.request(path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const parsed = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined;
      if (!res.ok) throw new ApiError(res.status, parsed);
      return parsed as T;
    };
    return {
      baseUrl: api.baseUrl,
      request: api.request,
      get: <T>(p: string) => call<T>('GET', p),
      post: <T>(p: string, b?: unknown) => call<T>('POST', p, b ?? {}),
      put: <T>(p: string, b?: unknown) => call<T>('PUT', p, b ?? {}),
      patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b ?? {}),
      del: <T>(p: string) => call<T>('DELETE', p),
      /** Saves a file served by Notes (an export) through a blob: the browser cannot send the token itself. */
      async save(path: string, name: string): Promise<void> {
        const res = await api.request(path);
        if (!res.ok) throw new ApiError(res.status, undefined);
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      },
    };
  }, [api]);
}

export type Notes = ReturnType<typeof useNotes>;

/**
 * The access token for the live-editing WebSocket, which cannot carry an Authorization header.
 * LOCAL WORKAROUND, candidate for @tunako/react (a `useToken()` next to `useApi`): `@tunako/react` keeps the
 * session's `getToken` private, so this reads the token the OIDC client stored in localStorage.
 */
export function useTokenReader(): () => string {
  const { issuer, clientId } = useConfig();
  return useCallback(() => {
    const raw = localStorage.getItem(`oidc.user:${issuer}:${clientId}`);
    return raw ? (JSON.parse(raw) as { access_token: string }).access_token : '';
  }, [issuer, clientId]);
}

/** The message of an API error, for a line under a form. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const b = e.body as { message?: string | string[]; error?: string } | undefined;
    const m = Array.isArray(b?.message) ? b?.message.join(', ') : b?.message;
    return m ?? b?.error ?? `Erreur ${e.status}`;
  }
  return e instanceof Error ? e.message : String(e);
}

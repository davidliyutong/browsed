export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof ApiError && err.code === "aborted") ||
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

type Listener = (err: ApiError) => void;
const unauthorizedListeners = new Set<Listener>();

/** Subscribe to 401s from non-auth endpoints (session expired / revoked). */
export function onUnauthorized(fn: Listener) {
  unauthorizedListeners.add(fn);
  return () => void unauthorizedListeners.delete(fn);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseError(status: number, statusText: string, text: string): ApiError {
  const data = text ? safeJson(text) : undefined;
  const err = (data as { error?: { code?: string; message?: string } } | undefined)?.error;
  return new ApiError(status, err?.code ?? "internal", err?.message ?? statusText);
}

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  init?: { headers?: Record<string, string>; quiet401?: boolean; signal?: AbortSignal },
): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", ...init?.headers };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      signal: init?.signal,
    });
  } catch (e) {
    if (init?.signal?.aborted || (e instanceof Error && e.name === "AbortError")) {
      throw new ApiError(0, "aborted", "Request aborted");
    }
    throw new ApiError(0, "network", (e as Error).message);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!res.ok) {
    const e = parseError(res.status, res.statusText, text);
    if (res.status === 401 && !init?.quiet401 && (e.code === "unauthorized" || e.code === "mfa_required")) {
      unauthorizedListeners.forEach((fn) => fn(e));
    }
    throw e;
  }
  return (text ? safeJson(text) : undefined) as T;
}

export function uploadBinary<T>(
  path: string,
  file: Blob,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError(0, "aborted", "Upload aborted"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", path, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("Accept", "application/json");
    const onAbortSignal = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener("abort", onAbortSignal);
    signal?.addEventListener("abort", onAbortSignal, { once: true });

    if (onProgress) {
      xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      });
    }
    xhr.addEventListener("load", () => {
      cleanup();
      const text = xhr.responseText ?? "";
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve((text ? safeJson(text) : undefined) as T);
        return;
      }
      const err = parseError(xhr.status, xhr.statusText, text);
      if (xhr.status === 401 && (err.code === "unauthorized" || err.code === "mfa_required")) {
        unauthorizedListeners.forEach((fn) => fn(err));
      }
      reject(err);
    });
    xhr.addEventListener("error", () => {
      cleanup();
      reject(new ApiError(0, "network", "Network error"));
    });
    xhr.addEventListener("abort", () => {
      cleanup();
      reject(new ApiError(0, "aborted", "Upload aborted"));
    });
    xhr.send(file);
  });
}

export const http = {
  get: <T>(path: string, init?: Parameters<typeof request>[3]) => request<T>("GET", path, undefined, init),
  post: <T>(path: string, body?: unknown, init?: Parameters<typeof request>[3]) =>
    request<T>("POST", path, body === undefined ? undefined : body, init),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  del: <T = void>(path: string) => request<T>("DELETE", path),
};

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** Derives ws:// or wss:// WebSocket URL from current window.location. */
export function wsUrl(path: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${path}`;
}

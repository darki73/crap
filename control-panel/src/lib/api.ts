export type Provider = {
  name: string;
  "base-url": string;
  disabled?: boolean;
  keys: { "api-key": string; [key: string]: unknown }[];
  models?: { name: string; alias?: string }[];
  [key: string]: unknown;
};
export type QuotaObservation = {
  observed_at?: string;
  signals?: Record<string, string>;
};
export type Credential = {
  id: string;
  auth_index?: string;
  name: string;
  provider: string;
  type?: string;
  email?: string;
  disabled: boolean;
  status?: string;
  status_message?: string;
  requires_sign_in?: boolean;
  quota?: QuotaObservation;
  runtime_only?: boolean;
  supports_quota?: boolean;
  quota_provider?: string;
};
export type Config = {
  access: { "api-keys"?: string[] };
  "api-keys": Record<string, Provider[]>;
  routing: { strategy?: string; retry?: { "request-retry"?: number } };
  observability: {
    logs?: { debug?: boolean; "logging-to-file"?: boolean };
    usage?: { "usage-statistics-enabled"?: boolean };
  };
};
export type Usage = Record<
  string,
  Record<string, { success: number; failed: number }>
>;
// Only share the read-only workspace status within this tab. No persistent
// storage, credential/config caching or cross-workspace keys.
let statusRead: { promise: Promise<unknown>; expires: number } | undefined;
function sharedStatus() {
  if (!statusRead || statusRead.expires <= Date.now()) {
    const entry = { expires: Infinity, promise: readJSON("/integrations", {}) };
    statusRead = entry;
    entry.promise.then(
      () => {
        entry.expires = Date.now() + 750;
      },
      () => {
        if (statusRead === entry) statusRead = undefined;
      },
    );
  }
  return statusRead.promise;
}

async function readJSON(path: string, options: RequestInit) {
  const response = await apiResponse(path, options);
  return response.json().catch(() => null);
}
export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  if (
    path !== "/integrations" ||
    Object.keys(options).some((key) => key !== "signal")
  )
    return (await readJSON(path, options)) as T;
  for (;;) {
    options.signal?.throwIfAborted();
    const pending = sharedStatus();
    const data = await pending;
    options.signal?.throwIfAborted();
    if (statusRead?.promise === pending) return structuredClone(data) as T;
  }
}
export async function apiResponse(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  headers.set("X-Panel-Client", "cliproxy-panel");
  if (
    options.body &&
    !(options.body instanceof FormData) &&
    !headers.has("Content-Type")
  )
    headers.set("Content-Type", "application/json");
  const invalidate = (options.method ?? "GET").toUpperCase() !== "GET";
  if (invalidate) statusRead = undefined;
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { ...options, headers });
  } finally {
    if (invalidate) statusRead = undefined;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new APIError(
      response.status,
      body?.message || body?.error || `Request failed (${response.status})`,
    );
  }
  return response;
}
export class APIError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function optionalConfig<T>(path: string, fallback: T): Promise<T> {
  try {
    return await api<T>(path);
  } catch (error) {
    if (error instanceof APIError && error.status === 404) return fallback;
    throw error;
  }
}
export const write = <T>(path: string, method: string, value: unknown) =>
  api<T>(path, { method, body: JSON.stringify(value) });
export const errorMessage = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";

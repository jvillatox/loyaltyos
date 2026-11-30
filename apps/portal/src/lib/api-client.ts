import { resolveProgramId } from "./program";

const API_BASE = "/api/v1";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function fetchApi<T>(path: string, options: RequestInit = {}): Promise<T> {
  const programId = resolveProgramId();

  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      // Only declare a JSON content type when a body is present: Fastify 5
      // rejects a bodyless request (e.g. DELETE) that claims `application/json`.
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(programId ? { "X-Program-Id": programId } : {}),
      ...(options.headers as Record<string, string> | undefined),
    },
  });

  if (response.status === 401) {
    sessionStorage.removeItem("auth-token");
    sessionStorage.removeItem("member-id");
    window.dispatchEvent(new CustomEvent("loyaltyos:auth-required"));
    throw new ApiError(401, "Session expired");
  }

  const body = (await response.json()) as { data?: T; error?: { message: string } };
  if (!response.ok) {
    throw new ApiError(response.status, body.error?.message ?? `Request failed`);
  }

  return body.data as T;
}

export async function postApi<T>(path: string, data: unknown): Promise<T> {
  return fetchApi<T>(path, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function patchApi<T>(path: string, data: unknown): Promise<T> {
  return fetchApi<T>(path, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

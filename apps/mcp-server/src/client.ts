import axios, { type AxiosInstance } from "axios";

export interface RequestOptions {
  params?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/**
 * Thin HTTP executor for the LoyaltyOS REST API. It does not know about
 * individual tools — each tool builds its own path, query, and body from the
 * shared `@loyaltyos/api-contract` schemas, then calls `get`/`post` here.
 *
 * Authentication uses a personal access token (`LOYALTYOS_TOKEN`) sent as
 * `Authorization: Bearer <token>`. The API resolves the token to an admin
 * session with an effective role, so every tool — including the member reads —
 * inherits that admin's program scope and permissions.
 */
export class LoyaltyOSClient {
  private readonly http: AxiosInstance;

  constructor(baseUrl: string, token: string) {
    // Optional program selection: the operator pins every tool to a specific
    // in-scope program via LOYALTYOS_PROGRAM_ID → X-Program-Id. The API validates
    // it against the PAT's membership and 403s on an out-of-scope value.
    const programId = process.env.LOYALTYOS_PROGRAM_ID;
    this.http = axios.create({
      baseURL: baseUrl,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(programId ? { "X-Program-Id": programId } : {}),
      },
      timeout: 15_000,
    });
  }

  async get<T = unknown>(path: string, options?: RequestOptions): Promise<T> {
    const { data } = await this.http.get<T>(path, {
      params: options?.params,
      headers: options?.headers,
    });
    return data;
  }

  async post<T = unknown>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    const { data } = await this.http.post<T>(path, body, {
      params: options?.params,
      headers: options?.headers,
    });
    return data;
  }
}

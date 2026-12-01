import type { ImageRef } from "./ref.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
].join(", ");

export class RegistryError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/**
 * Minimal OCI distribution client. Works anonymously against Docker Hub, GHCR, Quay and any
 * registry that implements the standard Bearer token challenge (or no auth at all).
 */
export class RegistryClient {
  private tokens = new Map<string, string>();

  constructor(private fetchImpl: FetchLike = (u, i) => fetch(u, i), private timeoutMs = 15000) {}

  private base(ref: ImageRef) {
    const insecure = ref.registry.startsWith("localhost") || /^127\.|^\d+\.\d+\.\d+\.\d+:\d+$/.test(ref.registry);
    return `${insecure ? "http" : "https"}://${ref.registry}/v2/${ref.repository}`;
  }

  private async request(ref: ImageRef, url: string, init: RequestInit = {}): Promise<Response> {
    const key = `${ref.registry}/${ref.repository}`;
    const doFetch = async (token?: string) => {
      const headers = new Headers(init.headers);
      if (token) headers.set("Authorization", `Bearer ${token}`);
      // Retry transient network failures (DNS hiccups right after container start, resets).
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(this.timeoutMs) });
        } catch (e) {
          if (attempt >= 2) throw new RegistryError(`Network error talking to ${ref.registry}: ${(e as Error).message}`);
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1) ** 2));
        }
      }
    };
    let res = await doFetch(this.tokens.get(key));
    if (res.status === 401) {
      const challenge = res.headers.get("www-authenticate") ?? "";
      const token = await this.fetchToken(challenge, ref);
      if (!token) throw new RegistryError("Registry requires credentials (private image?)", 401);
      this.tokens.set(key, token);
      res = await doFetch(token);
    }
    return res;
  }

  /** Parse `Bearer realm="...",service="...",scope="..."` and fetch an anonymous pull token. */
  private async fetchToken(challenge: string, ref: ImageRef): Promise<string | null> {
    if (!/^bearer/i.test(challenge)) return null;
    const params: Record<string, string> = {};
    for (const m of challenge.matchAll(/(\w+)="([^"]*)"/g)) params[m[1]!.toLowerCase()] = m[2]!;
    if (!params.realm) return null;
    const u = new URL(params.realm);
    if (params.service) u.searchParams.set("service", params.service);
    u.searchParams.set("scope", params.scope ?? `repository:${ref.repository}:pull`);
    const res = await this.fetchImpl(u.toString(), { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { token?: string; access_token?: string };
    return body.token ?? body.access_token ?? null;
  }

  /** Digest of the manifest (or index) a tag currently points to. HEAD requests don't count toward Hub pull limits. */
  async getDigest(ref: ImageRef, tag = ref.tag): Promise<string> {
    const url = `${this.base(ref)}/manifests/${encodeURIComponent(tag)}`;
    let res = await this.request(ref, url, { method: "HEAD", headers: { Accept: MANIFEST_ACCEPT } });
    let digest = res.headers.get("docker-content-digest");
    if (!digest && res.ok) {
      // Some registries omit the header on HEAD; fall back to GET.
      res = await this.request(ref, url, { method: "GET", headers: { Accept: MANIFEST_ACCEPT } });
      digest = res.headers.get("docker-content-digest");
    }
    if (res.status === 404) throw new RegistryError(`Tag ${tag} not found`, 404);
    if (!res.ok) throw new RegistryError(`Registry returned ${res.status}`, res.status);
    if (!digest) throw new RegistryError("Registry did not return a digest");
    return digest;
  }

  /**
   * When an image was built, from its config blob (`created`). For multi-arch indexes the linux/amd64
   * (else first) manifest is used. Three small requests; callers cache the result.
   */
  async getCreated(ref: ImageRef, tag = ref.tag): Promise<string | null> {
    const get = async (path: string, accept: string) => {
      const res = await this.request(ref, `${this.base(ref)}/${path}`, { headers: { Accept: accept } });
      if (!res.ok) throw new RegistryError(`Registry returned ${res.status}`, res.status);
      return (await res.json()) as any;
    };
    let manifest = await get(`manifests/${encodeURIComponent(tag)}`, MANIFEST_ACCEPT);
    if (Array.isArray(manifest.manifests)) {
      const pick = manifest.manifests.find((m: any) => m.platform?.os === "linux" && m.platform?.architecture === "amd64") ?? manifest.manifests[0];
      if (!pick?.digest) return null;
      manifest = await get(`manifests/${pick.digest}`, MANIFEST_ACCEPT);
    }
    const cfg = manifest.config?.digest;
    if (!cfg) return null;
    const blob = await get(`blobs/${cfg}`, "application/json");
    return typeof blob.created === "string" ? blob.created : null;
  }

  /** All tags of a repository, following `Link` pagination. Capped to keep huge repos cheap. */
  async listTags(ref: ImageRef, maxPages = 30): Promise<string[]> {
    const tags: string[] = [];
    let url: string | null = `${this.base(ref)}/tags/list?n=1000`;
    for (let page = 0; url && page < maxPages; page++) {
      const res = await this.request(ref, url, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new RegistryError(`Tag list returned ${res.status}`, res.status);
      const body = (await res.json()) as { tags?: string[] | null };
      tags.push(...(body.tags ?? []));
      const link = res.headers.get("link");
      const m = link ? /<([^>]+)>;\s*rel="?next"?/.exec(link) : null;
      url = m ? new URL(m[1]!, url).toString() : null;
    }
    return tags;
  }
}

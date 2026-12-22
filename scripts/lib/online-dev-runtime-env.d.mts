/** SDK base URL keys mirrored from `sdkwork-specs/tools/browser-cloud-api-base.mjs`. */
export const SDK_BASE_URL_KEYS: readonly string[];

/** Runtime-env key consumed by the mall browser SDK base resolver during online dev. */
export const ONLINE_DEV_API_BASE_URL_ENV: string;

/** Project one runtime-env document for an online-dev session. */
export function projectOnlineDevRuntimeEnvDocument(
  document: Record<string, unknown>,
  options?: {
    edgeOrigin?: string;
    sameOriginFanout?: boolean;
    rendererOrigin?: string;
    identity?: Record<string, string>;
  },
): Record<string, unknown>;

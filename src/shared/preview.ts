import { z } from 'zod';

export const PREVIEW_LIFETIME = 30 * 60000;
export const PREVIEW_BODY_LIMIT = 2 * 1024 * 1024;
export const PREVIEW_CHUNK = 256 * 1024;
export const PREVIEW_RESPONSE_LIMIT = 32 * 1024 * 1024;
export const PREVIEW_COOKIE = '__Host-codex_preview';
export const previewId = z.string().regex(/^[a-f0-9]{32}$/);
export const previewHeaders = z
  .array(z.tuple([z.string().max(200), z.string().max(8192)]))
  .max(80)
  .refine(
    (headers) =>
      headers.reduce((size, [key, value]) => size + key.length + value.length, 0) <= 32768,
  );
export const previewPath = z
  .string()
  .min(1)
  .max(8192)
  .refine(
    (path) => path.startsWith('/') && !path.startsWith('//') && !/[\x00-\x20\x7f\\#]/.test(path),
  );
export const previewBase64 = z
  .string()
  .max(Math.ceil(PREVIEW_BODY_LIMIT / 3) * 4)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export const previewHTTP = z.object({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  path: previewPath,
  headers: previewHeaders,
  body: previewBase64.optional(),
});
export const previewWS = z.object({
  path: previewPath,
  headers: previewHeaders,
  protocols: z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/),
    )
    .max(16),
});
export interface PreviewHead {
  id: string;
  status: number;
  headers: [string, string][];
}
export interface PreviewChunk {
  data: string;
  done: boolean;
}
export interface PreviewFrame {
  data: string;
  binary: boolean;
}
export interface PreviewFrames {
  frames: PreviewFrame[];
  closed?: { code: number; reason: string };
}
export interface PreviewOpened {
  id: string;
  url: string;
  pageUrl: string;
  expiresAt: number;
  machine: string;
}

export function localhostURL(value: string): URL | null {
  try {
    if (value.length > 8192 || /[\x00-\x20\x7f\\]/.test(value)) return null;
    const explicit = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i;
    if (!explicit.test(value)) return null;
    const url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    if (url.port === '0') return null;
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
      return null;
    return url;
  } catch {
    return null;
  }
}
export function targetPath(origin: string, path: string) {
  previewPath.parse(path);
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new Error('Preview path must stay on its selected PC and port.');
  return url;
}
export function previewCookieName(secure: boolean) {
  return secure ? PREVIEW_COOKIE : 'dev_codex_preview';
}
export function requestHeaders(headers: [string, string][], origin: string) {
  const result: Record<string, string> = {};
  for (const [rawKey, value] of previewHeaders.parse(headers)) {
    const key = rawKey.toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(key) || /[\r\n\0]/.test(value))
      throw new Error('Invalid preview header');
    if (
      /^(?:host|connection|upgrade|content-length|transfer-encoding|accept-encoding|trailer|te|expect|forwarded|proxy-.*|x-forwarded-.*|x-codex-.*|cf-.*|sec-.*)$/.test(
        key,
      )
    )
      continue;
    if (key === 'cookie') {
      result[key] = value
        .split(';')
        .filter((part) => !/^(?:__Host-codex_preview|dev_codex_preview)=/.test(part.trim()))
        .join(';');
    } else if (key === 'origin') result[key] = origin;
    else if (key === 'referer') {
      try {
        const source = new URL(value);
        result[key] = origin + source.pathname + source.search;
      } catch {
        /* Omit invalid referrer. */
      }
    } else result[key] = value;
  }
  result.host = new URL(origin).host;
  result['accept-encoding'] = 'identity';
  return result;
}
export function bytesToBase64(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}
export function base64ToBytes(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

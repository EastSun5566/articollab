import { SYNC_PROTOCOL } from "@articollab/sync";

/** For raw handler requests. Transport tests use the version sent by the client itself. */
export function syncRequest(url: string | URL, init?: RequestInit): Request {
  const request = new Request(url, init);
  request.headers.set("Articollab-Protocol", String(SYNC_PROTOCOL));
  return request;
}

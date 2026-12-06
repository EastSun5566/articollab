import { integerOption } from "@articollab/core/adapter";
import { bodyTooLarge, DEFAULT_MAX_BODY_SIZE, readBody } from "./http-body.ts";

/**
 * Marks a request one host forwarded to the host that holds its document. That host does not
 * forward it again, so two hosts that disagree about the holder cannot pass it back and forth.
 */
export const FORWARDED_HEADER = "articollab-forwarded";

/** Headers that belong to one connection, not to the request or response it carries. */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host"];

/**
 * Forwards a sync request to the host that holds its document, at `holder`, such as
 * `http://10.0.0.5:3000`: the same method, path, query, headers and body, and the request's abort
 * signal. Bodies over `maxBodySize` bytes answer 413 locally. A sync host passes its own limit.
 * The response, an event stream included, is passed back as it arrives. It rejects when the holder
 * cannot be reached; the host then answers 502.
 */
export async function forwardRequest(request: Request, holder: string, maxBodySize = DEFAULT_MAX_BODY_SIZE): Promise<Response> {
  const limit = integerOption(maxBodySize, "maxBodySize", 0);
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request, limit);
  if (body === null) return bodyTooLarge(limit);
  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, holder);
  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  headers.set(FORWARDED_HEADER, "1");
  const response = await fetch(target, {
    method: request.method, headers, signal: request.signal, redirect: "manual", ...(body === undefined ? {} : { body }),
  });
  // fetch has already decoded the body, so its encoding and length no longer describe it.
  const passed = new Headers(response.headers);
  for (const name of [...HOP_BY_HOP, "content-encoding", "content-length"]) passed.delete(name);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: passed });
}

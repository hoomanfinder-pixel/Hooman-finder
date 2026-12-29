import { readBoundedBody } from "./shelter-logo-validator.cjs";

export function trustedFetch(base, request, limit, method) {
  let count = 0;
  const site = new URL(base);
  return async (input, options = {}) => {
    const target = new URL(input);
    if (++count > limit || target.protocol !== "https:" || target.origin !== site.origin ||
        !target.pathname.startsWith(site.pathname) || (options.method || "GET").toUpperCase() !== method) throw Error("request_scope");
    const timeout = AbortSignal.timeout(15000);
    const response = await request(input, { ...options, redirect: "error",
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout });
    if (!response.body) return response;
    const body = await readBoundedBody(response, 12000000);
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

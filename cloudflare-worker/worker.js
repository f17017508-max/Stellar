/**
 * Cloudflare Worker — прокси к Railway API (для РФ / zapret).
 * UPSTREAM задаётся в wrangler.toml [vars] или Cloudflare Dashboard → Variables.
 */
export default {
  async fetch(request, env) {
    const upstream = (env.UPSTREAM || "https://stellar-production-b897.up.railway.app").replace(/\/$/, "");
    const inUrl = new URL(request.url);
    const outUrl = upstream + inUrl.pathname + inUrl.search;

    const headers = new Headers(request.headers);
    headers.set("Host", new URL(upstream).host);

    const init = {
      method: request.method,
      headers,
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
    }

    try {
      const resp = await fetch(outUrl, init);
      return new Response(resp.body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      });
    } catch (e) {
      return Response.json({ error: "upstream unreachable" }, { status: 502 });
    }
  },
};

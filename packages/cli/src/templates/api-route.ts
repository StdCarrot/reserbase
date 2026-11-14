export const routeMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

export function routeExports(hostMethods: ReadonlyMap<string, number>, composed: boolean) {
  return routeMethods.map((method) => {
    if (!composed) {
      return `export function ${method}(request: Request) {
  return getReserbase().${method}(request);
}`;
    }
    if (hostMethods.has(method)) {
      if (hostMethods.get(method) === 0) {
        return `export function ${method}(request: Request) {
  return isReserbaseApiRequest(request) ? getReserbase().${method}(request) : hostReserbase${method}();
}`;
      }
      return `export function ${method}(...args: Parameters<typeof hostReserbase${method}>) {
  return isReserbaseApiRequest(args[0]) ? getReserbase().${method}(args[0]) : hostReserbase${method}(...args);
}`;
    }
    if (method === "HEAD" && hostMethods.has("GET")) {
      const noArguments = hostMethods.get("GET") === 0;
      return `export async function HEAD(${noArguments ? "request: Request" : "...args: Parameters<typeof hostReserbaseGET>"}) {
  const originalRequest = ${noArguments ? "request" : "args[0]"};
  if (isReserbaseApiRequest(originalRequest)) return getReserbase().HEAD(originalRequest);
  return hostReserbaseGET(${noArguments ? "" : "...args"});
}`;
    }
    const allow = [...new Set([...routeMethods.filter((item) => hostMethods.has(item)
      || (item === "HEAD" && hostMethods.has("GET"))), "OPTIONS"])].sort().join(", ");
    const fallback = method === "OPTIONS" ? `204, headers: { Allow: ${JSON.stringify(allow)} }` : "405";
    return `export function ${method}(request: Request) {
  return isReserbaseApiRequest(request) ? getReserbase().${method}(request) : new Response(null, { status: ${fallback} });
}`;
  }).join("\n\n");
}

export function renderRoute(importPath: string) {
  return `import { getReserbase } from ${JSON.stringify(importPath)};

export const runtime = "nodejs";

${routeExports(new Map(), false)}
`;
}

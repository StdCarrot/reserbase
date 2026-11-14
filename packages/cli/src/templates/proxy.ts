export function renderProxy(importPath: string, hostProxy?: string, named = false) {
  return `import { composeReserbaseProxy } from "@reserbase/next";
import type { NextProxy } from "next/server";
import { getReserbase, isReserbaseDavRequest } from ${JSON.stringify(importPath)};

${hostProxy === undefined ? "" : `const existingProxy: NextProxy = ${hostProxy};\n\n`}const reserbaseProxy: NextProxy = (request, event) =>
  isReserbaseDavRequest(request)
    ? composeReserbaseProxy(getReserbase()${hostProxy === undefined ? "" : ", existingProxy"})(request, event)
    : ${hostProxy === undefined ? "undefined" : "existingProxy(request, event)"};

${named ? "export const proxy = reserbaseProxy;" : "export default reserbaseProxy;"}
`;
}

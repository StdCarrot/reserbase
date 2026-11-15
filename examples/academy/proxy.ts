import { academyComposition } from "./src/reserbase.js";

export default academyComposition.proxy;

export const config = {
  matcher: ["/reserbase/dav/:path*"],
};

import { autoServiceComposition } from "./src/reserbase.js";

export default autoServiceComposition.proxy;

export const config = {
  matcher: ["/reserbase/dav/:path*"],
};

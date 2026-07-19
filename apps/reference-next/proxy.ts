import type { NextProxy } from "next/server.js";

import { referenceProxy } from "./src/reserbase.js";

const proxy: NextProxy = referenceProxy;

export default proxy;

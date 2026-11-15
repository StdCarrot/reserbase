import { createReferencePaymentCallbackPost } from "@reserbase/example-shared/payment-callback";

import { museumComposition } from "../../../../../src/reserbase.js";

export const runtime = "nodejs";
export const POST = createReferencePaymentCallbackPost(museumComposition.resolveDeliveryRuntime);

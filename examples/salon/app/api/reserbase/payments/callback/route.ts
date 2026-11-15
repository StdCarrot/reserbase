import { createReferencePaymentCallbackPost } from "@reserbase/example-shared/payment-callback";

import { salonComposition } from "../../../../../src/reserbase.js";

export const runtime = "nodejs";
export const POST = createReferencePaymentCallbackPost(salonComposition.resolveDeliveryRuntime);

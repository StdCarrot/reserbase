import { createReferencePaymentCallbackPost } from "@reserbase/example-shared/payment-callback";

import { referenceReserbase } from "../../../../../src/reserbase.js";

export { createReferencePaymentCallbackPost } from "@reserbase/example-shared/payment-callback";

export const runtime = "nodejs";
export const POST = createReferencePaymentCallbackPost(referenceReserbase.resolveDeliveryRuntime);

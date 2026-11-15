import { StableError } from "@reserbase/core";
import { runExtensionPreCommitValidators, type PublicBookingCreationPreparation } from "@reserbase/server";

import { vehicleOfferings } from "./catalog.js";
import {
  autoServiceExtension,
  autoServiceVehicleEntityName,
  type AutoServiceHostVehicleRecord,
  type VehicleInput,
} from "./extension.js";

export const prepareVehicleBooking: PublicBookingCreationPreparation = async ({
  context, manager, offering, extensionData,
}) => {
  const serviceKind = offering.serviceId === "auto-service" && Object.hasOwn(vehicleOfferings, offering.serviceOfferingId)
    ? vehicleOfferings[offering.serviceOfferingId as keyof typeof vehicleOfferings]
    : undefined;
  if (extensionData !== undefined && (
    !serviceKind || Object.keys(extensionData).some((name) => name !== autoServiceExtension.name)
  )) {
    throw new StableError("BOOKING_EXTENSION_UNSUPPORTED", "Booking extension data is unsupported.");
  }
  if (serviceKind === undefined) return;
  const vehicle = extensionData?.[autoServiceExtension.name] as VehicleInput | undefined;
  if (vehicle === undefined) {
    if (serviceKind === "GENERIC_INSPECTION") return;
    throw new StableError("VEHICLE_COMPATIBILITY_REJECTED", "Vehicle facts are required for the selected service.");
  }

  await runExtensionPreCommitValidators(autoServiceExtension.preCommitValidators, { serviceKind, vehicle });
  const repository = manager.getRepository<AutoServiceHostVehicleRecord>(autoServiceVehicleEntityName);
  return {
    externalIdentifiers: { "auto-service.vehicleId": vehicle.vehicleId },
    async persist(bookingId) {
      await repository.insert({
        organizationId: context.organizationId,
        vehicleId: vehicle.vehicleId,
        bookingId,
        category: vehicle.category ?? null,
        manufacturer: vehicle.manufacturer ?? null,
        model: vehicle.model ?? null,
      });
    },
  };
};

import { redirect } from "next/navigation.js";

import { autoServiceReserbase } from "../src/reserbase.js";

export default function VehicleServiceHome() {
  redirect(autoServiceReserbase.publicMountPaths.administrationPath);
}

export const museumOrganizationId = "museum-organization";
export const museumScopeNodeId = "museum";

export const admissionProducts = [
  { id: "scheduled-visit", label: "Scheduled visit", fixed: true },
  { id: "open-gallery-tour", label: "Open gallery tour", fixed: true },
  { id: "gallery-entry", label: "Gallery entry", fixed: false },
  { id: "guided-entry", label: "Guided gallery entry", fixed: false },
  { id: "open-gallery-entry", label: "Open gallery entry", fixed: false },
  { id: "paid-exhibition", label: "Paid exhibition", fixed: true },
] as const;

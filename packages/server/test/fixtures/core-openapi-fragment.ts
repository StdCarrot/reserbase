export const CORE_OPENAPI_FRAGMENT = Object.freeze({
  openapi: "3.1.0",
  info: Object.freeze({ title: "Reserbase Core", version: "1.0.0" }),
  paths: Object.freeze({
    "/organizations": Object.freeze({
      get: Object.freeze({
        operationId: "systemOrganization.list",
        responses: Object.freeze({
          "200": Object.freeze({ description: "Organizations" }),
        }),
      }),
    }),
  }),
  components: Object.freeze({
    schemas: Object.freeze({
      Organization: Object.freeze({ type: "object" }),
    }),
  }),
  "x-reserbase-permissions": Object.freeze([
    "reserbase.system-organization.read",
  ]),
});

import type { FormEvent } from "react";
import type {
  CoreOperationId,
  JsonObject,
  JsonValue,
  OperationInput,
} from "@reserbase/sdk";

import {
  ENGLISH_ADMIN_TRANSLATOR,
} from "../i18n/resolve-locale.js";
import type { AdminTranslator } from "../i18n/catalog.js";

export type PolicyOverrideState = "INHERIT" | "VALUE" | "DISABLED" | "UNLIMITED";

export interface ResolvedPolicyView {
  readonly state: "VALUE" | "DISABLED" | "UNLIMITED";
  readonly value?: JsonValue;
  readonly source: Readonly<{
    ownerKind: "ORGANIZATION" | "SCOPE" | "RESOURCE" | "OFFERING";
    ownerId: string;
  }>;
}

export type AdminFormSubmit = (
  operationId: CoreOperationId,
  input: OperationInput,
) => Promise<void>;

export type AdminQuerySubmit = (
  operationId: CoreOperationId,
  input: OperationInput,
) => Promise<void>;

export function createPolicyOverrideValue(
  state: PolicyOverrideState,
  serializedValue: string,
): JsonObject {
  if (state !== "VALUE") return Object.freeze({ state });
  let value: JsonValue;
  try {
    value = JSON.parse(serializedValue) as JsonValue;
  } catch (error) {
    throw new FieldInputError("value", true, { cause: error });
  }
  return Object.freeze({ state, value });
}

class FieldInputError extends TypeError {
  constructor(
    readonly fieldName: string,
    readonly invalidJson = false,
    options?: ErrorOptions,
  ) {
    super(invalidJson ? "Expected valid JSON." : "Expected a valid field value.", options);
  }
}

function clearFieldError(event: FormEvent<HTMLFormElement>) {
  const field = event.target;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
    field.setCustomValidity("");
  }
}

function stringField(formData: FormData, name: string) {
  const value = formData.get(name);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FieldInputError(name);
  }
  return value.trim();
}

function jsonField(formData: FormData, name: string): JsonValue {
  const value = stringField(formData, name);
  try {
    return JSON.parse(value) as JsonValue;
  } catch (error) {
    throw new FieldInputError(name, true, { cause: error });
  }
}

function policyState(formData: FormData): PolicyOverrideState {
  const state = stringField(formData, "state");
  if (
    state !== "INHERIT"
    && state !== "VALUE"
    && state !== "DISABLED"
    && state !== "UNLIMITED"
  ) {
    throw new FieldInputError("state");
  }
  return state;
}

function submitHandler(
  operationId: CoreOperationId,
  createInput: (formData: FormData) => OperationInput,
  onSubmit: AdminFormSubmit | undefined,
  translator: AdminTranslator,
) {
  if (onSubmit === undefined) return undefined;
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    let input: OperationInput;
    try {
      input = createInput(new FormData(form));
    } catch (error) {
      if (!(error instanceof FieldInputError)) throw error;
      const field = form.elements.namedItem(error.fieldName);
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
        field.setCustomValidity(translator.translate(error.invalidJson ? "form.invalidJson" : "form.invalidValue"));
        field.reportValidity();
        field.focus();
      }
      return;
    }
    void onSubmit(operationId, input);
  };
}

export function PolicyOverrideForm(props: Readonly<{
  ownerKind?: "ORGANIZATION" | "SCOPE" | "RESOURCE" | "OFFERING";
  ownerId?: string;
  policyKey?: string;
  resolved?: ResolvedPolicyView;
  errorId?: string;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  const resolvedValue = props.resolved === undefined
    ? translator.translate("policy.notLoaded")
    : props.resolved.state === "VALUE"
      ? JSON.stringify(props.resolved.value)
      : props.resolved.state;
  const handleSubmit = submitHandler(
    "policy.putOverride",
    (formData) => ({ body: {
      ownerKind: props.ownerKind ?? stringField(formData, "ownerKind"),
      ownerId: props.ownerId ?? stringField(formData, "ownerId"),
      policyKey: props.policyKey ?? stringField(formData, "policyKey"),
      value: createPolicyOverrideValue(
        policyState(formData),
        String(formData.get("value") ?? "null"),
      ),
    } }),
    props.onSubmit,
    translator,
  );

  return (
    <form
      onSubmit={handleSubmit}
      onInput={clearFieldError}
      aria-labelledby="policy-form-title"
      aria-describedby={props.errorId}
    >
      <h3 id="policy-form-title">{translator.translate("policy.title")}</h3>
      <p>{translator.translate("policy.resolvedValue", { value: resolvedValue })}</p>
      {props.resolved === undefined
        ? <p>{translator.translate("policy.sourceNotLoaded")}</p>
        : <p>{translator.translate("policy.source", {
            ownerKind: props.resolved.source.ownerKind,
            ownerId: props.resolved.source.ownerId,
          })}</p>}
      {props.ownerKind === undefined ? (
        <div>
          <label htmlFor="policy-owner-kind">{translator.translate("policy.ownerKind")}</label>
          <select id="policy-owner-kind" name="ownerKind" defaultValue="SCOPE">
            <option value="ORGANIZATION">{translator.translate("policy.organization")}</option>
            <option value="SCOPE">{translator.translate("policy.scope")}</option>
            <option value="RESOURCE">{translator.translate("policy.resource")}</option>
            <option value="OFFERING">{translator.translate("policy.offering")}</option>
          </select>
        </div>
      ) : <input type="hidden" name="ownerKind" value={props.ownerKind} />}
      {props.ownerId === undefined ? (
        <div>
          <label htmlFor="policy-owner-id">{translator.translate("policy.ownerId")}</label>
          <input id="policy-owner-id" name="ownerId" required />
        </div>
      ) : <input type="hidden" name="ownerId" value={props.ownerId} />}
      {props.policyKey === undefined ? (
        <div>
          <label htmlFor="policy-key">{translator.translate("policy.key")}</label>
          <input id="policy-key" name="policyKey" required />
        </div>
      ) : <input type="hidden" name="policyKey" value={props.policyKey} />}
      <label htmlFor="policy-state">{translator.translate("policy.overrideState")}</label>
      <select id="policy-state" name="state" defaultValue="INHERIT" onChange={(event) => {
        const value = event.currentTarget.form?.elements.namedItem("value");
        if (value instanceof HTMLInputElement) value.setCustomValidity("");
      }}>
        <option value="INHERIT">{translator.translate("policy.inherit")}</option>
        <option value="VALUE">{translator.translate("policy.value")}</option>
        <option value="DISABLED">{translator.translate("policy.disabled")}</option>
        <option value="UNLIMITED">{translator.translate("policy.unlimited")}</option>
      </select>
      <label htmlFor="policy-value">{translator.translate("policy.concreteValue")}</label>
      <input
        id="policy-value"
        name="value"
        defaultValue={resolvedValue}
        aria-describedby="policy-value-help"
      />
      <p id="policy-value-help">{translator.translate("policy.valueHelp")}</p>
      <button type="submit">{translator.translate("policy.save")}</button>
    </form>
  );
}

export interface CoreFormDefinition {
  readonly operationId: CoreOperationId;
  readonly title: string;
  readonly fields: readonly Readonly<{
    name: string;
    label: string;
    kind?: "text" | "json" | "nullable-text" | "number";
    required?: boolean;
  }>[];
}

function coreFieldValue(
  formData: FormData,
  field: CoreFormDefinition["fields"][number],
) {
  const raw = formData.get(field.name);
  if (field.kind === "nullable-text" && (raw === null || raw === "")) return null;
  if (field.required === false && (raw === null || raw === "")) {
    return undefined;
  }
  if (field.kind === "number") {
    const value = Number(stringField(formData, field.name));
    if (!Number.isSafeInteger(value)) throw new FieldInputError(field.name);
    return value;
  }
  return field.kind === "json"
    ? jsonField(formData, field.name)
    : stringField(formData, field.name);
}

export function CoreMutationForm(props: Readonly<{
  definition: CoreFormDefinition;
  errorId?: string;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  const handleSubmit = submitHandler(
    props.definition.operationId,
    (formData) => ({ body: Object.freeze(Object.fromEntries(
      props.definition.fields.map((field) => [
        field.name,
        coreFieldValue(formData, field),
      ]),
    )) as JsonObject }),
    props.onSubmit,
    translator,
  );
  const formId = `admin-form-${props.definition.operationId.replaceAll(".", "-")}`;

  return (
    <form
      onSubmit={handleSubmit}
      onInput={clearFieldError}
      aria-labelledby={`${formId}-title`}
      aria-describedby={props.errorId}
    >
      <h3 id={`${formId}-title`}>{props.definition.title}</h3>
      {props.definition.fields.map((field) => (
        <div key={field.name}>
          <label htmlFor={`${formId}-${field.name}`}>{field.label}</label>
          {field.kind === "json"
            ? <textarea id={`${formId}-${field.name}`} name={field.name} required={field.required !== false} />
            : <input id={`${formId}-${field.name}`} name={field.name} type={field.kind === "number" ? "number" : "text"} required={field.required !== false} />}
        </div>
      ))}
      <button type="submit">{translator.translate("form.submit", {
        title: props.definition.title,
      })}</button>
    </form>
  );
}

export function PathMutationForm(props: Readonly<{
  operationId: CoreOperationId;
  title: string;
  pathFields: readonly Readonly<{ name: string; label: string }>[];
  bodyFields: CoreFormDefinition["fields"];
  errorId?: string;
  onSubmit?: AdminFormSubmit;
  translator?: AdminTranslator;
}>) {
  const translator = props.translator ?? ENGLISH_ADMIN_TRANSLATOR;
  const handleSubmit = submitHandler(
    props.operationId,
    (formData) => ({
      path: Object.freeze(Object.fromEntries(props.pathFields.map((field) => [
        field.name,
        stringField(formData, field.name),
      ]))),
      body: Object.freeze(Object.fromEntries(props.bodyFields.map((field) => [
        field.name,
        coreFieldValue(formData, field),
      ]))) as JsonObject,
    }),
    props.onSubmit,
    translator,
  );
  const formId = `admin-form-${props.operationId.replaceAll(".", "-")}`;
  return (
    <form
      onSubmit={handleSubmit}
      onInput={clearFieldError}
      aria-labelledby={`${formId}-title`}
      aria-describedby={props.errorId}
    >
      <h3 id={`${formId}-title`}>{props.title}</h3>
      {props.pathFields.map((field) => (
        <div key={field.name}>
          <label htmlFor={`${formId}-${field.name}`}>{field.label}</label>
          <input id={`${formId}-${field.name}`} name={field.name} required />
        </div>
      ))}
      {props.bodyFields.map((field) => (
        <div key={field.name}>
          <label htmlFor={`${formId}-${field.name}`}>{field.label}</label>
          {field.kind === "json"
            ? <textarea id={`${formId}-${field.name}`} name={field.name} required={field.required !== false} />
            : <input id={`${formId}-${field.name}`} name={field.name} type={field.kind === "number" ? "number" : "text"} required={field.required !== false} />}
        </div>
      ))}
      <button type="submit">{translator.translate("form.submit", {
        title: props.title,
      })}</button>
    </form>
  );
}

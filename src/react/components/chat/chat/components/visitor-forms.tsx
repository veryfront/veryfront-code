import * as React from "react";
import type { UseChatResult } from "#veryfront/agent/react";
import {
  formAnswerHeader,
  formLifecyclePart,
  liveAnswerToken,
} from "#veryfront/chat/form-answer.ts";
import { isRecord } from "#veryfront/chat/ag-ui-helpers.ts";
import { csrfMutationHeaders } from "#veryfront/security/csrf/browser-mutation-headers.ts";

type Field = {
  name: string;
  label: string;
  description?: string;
  type:
    | "text"
    | "email"
    | "url"
    | "number"
    | "textarea"
    | "select"
    | "radio"
    | "checkbox"
    | "confirm";
  required?: boolean;
  defaultValue?: string | string[] | boolean;
  multiple?: boolean;
  allowOther?: boolean;
  options?: Array<{ value: string; label: string }>;
  details?: Array<{ value: string; label: string }>;
};

function isPair(value: unknown) {
  return isRecord(value) && typeof value.label === "string" && typeof value.value === "string";
}

function isField(field: unknown): field is Field {
  if (
    !isRecord(field) || field.secret || typeof field.name !== "string" || !field.name ||
    typeof field.label !== "string" ||
    (field.description != null && typeof field.description !== "string")
  ) return false;
  switch (field.type) {
    case "select":
    case "radio":
      return Array.isArray(field.options) && field.options.length > 0 &&
        field.options.every(isPair);
    case "confirm":
      return field.details === undefined ||
        (Array.isArray(field.details) && field.details.every(isPair));
    case "text":
    case "email":
    case "url":
    case "number":
    case "textarea":
    case "checkbox":
      return true;
    default:
      return false;
  }
}

function readForm(request: Record<string, unknown>) {
  const token = liveAnswerToken(request);
  const { id, runId, conversationId, fields, title, description } = request;
  if (
    !token || request.kind !== "form" || request.status !== "open" ||
    request.requestedResponderType !== "human" ||
    typeof id !== "string" || typeof runId !== "string" || typeof conversationId !== "string" ||
    typeof title !== "string" || !Array.isArray(fields) || !fields.length || fields.length > 100 ||
    !fields.every(isField) ||
    new Set(fields.map((f) => f.name)).size !== fields.length
  ) return;
  return {
    id,
    runId,
    conversationId,
    token,
    fields: fields as Field[],
    title,
    description: typeof description === "string" ? description : undefined,
  };
}
type VisitorForm = NonNullable<ReturnType<typeof readForm>>;

function Control({ field, index }: { field: Field; index: number }) {
  const name = "field-" + index;
  const initial = typeof field.defaultValue === "string" ? field.defaultValue : undefined;
  const required = field.required === true;
  const props = { name, required, "aria-label": field.label };
  switch (field.type) {
    case "checkbox":
      return (
        <input
          type="checkbox"
          name={name}
          defaultChecked={field.defaultValue === true}
          aria-label={field.label}
        />
      );
    case "confirm":
      return (
        <>
          {field.details?.map((detail, i) => <div key={i}>{detail.label}: {detail.value}</div>)}
          <select {...props} defaultValue="">
            <option value="">Choose</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
        </>
      );
    case "textarea":
      return <textarea {...props} defaultValue={initial} />;
    case "select":
    case "radio": {
      const multiple = field.multiple === true;
      const defaults = Array.isArray(field.defaultValue)
        ? field.defaultValue.filter((v) => typeof v === "string")
        : initial
        ? [initial]
        : [];
      return (
        <>
          <select
            {...props}
            multiple={multiple}
            required={required && !field.allowOther}
            defaultValue={multiple ? defaults : defaults[0] ?? ""}
          >
            {!multiple && <option value="">Choose</option>}
            {field.options?.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          {field.allowOther && (
            <input
              name={name + "-other"}
              aria-label={field.label + " (other)"}
              placeholder="Other"
            />
          )}
        </>
      );
    }
    default:
      return (
        <input
          {...props}
          type={field.type}
          step={field.type === "number" ? "any" : undefined}
          defaultValue={initial}
        />
      );
  }
}

function readValues(fields: Field[], data: FormData) {
  const values: Record<string, unknown> = Object.create(null);
  for (const [index, field] of fields.entries()) {
    const name = "field-" + index;
    const entries = data.getAll(name).map(String).filter(Boolean);
    const other = String(data.get(name + "-other") ?? "").trim();
    if (other) entries.push(other);
    if (field.type === "checkbox") values[field.name] = data.has(name);
    else if (!entries.length) {
      if (field.required) return;
    } else if (field.type === "number") values[field.name] = Number(entries[0]);
    else if (field.type === "confirm") values[field.name] = entries[0] === "yes";
    else values[field.name] = field.multiple ? entries : entries.at(-1);
  }
  return values;
}

function AnswerForm({ api, request }: { api: string; request: VisitorForm }) {
  const [status, setStatus] = React.useState<"ready" | "sending" | "sent" | "error" | "invalid">(
    "ready",
  );
  const pending = React.useRef(false);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    const values = readValues(request.fields, new form.ownerDocument.defaultView!.FormData(form));
    if (!values) {
      setStatus("invalid");
      return;
    }
    pending.current = true;
    setStatus("sending");
    try {
      const response = await fetch(api, {
        method: "POST",
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: csrfMutationHeaders(api, {
          headers: { "Content-Type": "application/json", [formAnswerHeader]: "1" },
        }),
        body: JSON.stringify({
          input_request_id: request.id,
          conversation_id: request.conversationId,
          run_id: request.runId,
          answer_token: request.token,
          values,
        }),
      });
      if (response.ok && (await response.json()).accepted === true) {
        setStatus("sent");
        return;
      }
    } catch {
      // Keep the visitor's edits in place. Never render an upstream response.
    }
    pending.current = false;
    setStatus("error");
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border p-4">
      <fieldset disabled={status === "sending" || status === "sent"} className="space-y-3">
        <legend className="font-medium">{request.title}</legend>
        {request.description && <p>{request.description}</p>}
        {request.fields.map((field, index) => (
          <div key={field.name} className="grid gap-1">
            <span>{field.label}{field.required && field.type !== "checkbox" && " *"}</span>
            {field.description && <small>{field.description}</small>}
            <Control field={field} index={index} />
          </div>
        ))}
        <button type="submit" className="rounded-md border px-3 py-1">
          {status === "sent" ? "Sent" : status === "sending" ? "Sending…" : "Submit"}
        </button>
      </fieldset>
      {status === "error" && (
        <p role="alert">Could not send your answer. Check that the form is still open.</p>
      )}
      {status === "invalid" && <p role="alert">Complete the required fields.</p>}
    </form>
  );
}

export function VisitorForms({ api, chat }: {
  api?: string;
  chat: Pick<UseChatResult, "messages" | "isLoading" | "streamingMessageId">;
}) {
  const { isLoading, messages, streamingMessageId } = chat;
  if (!api || !isLoading || !streamingMessageId) return null;
  const parts = messages.find((message) => message.id === streamingMessageId)?.parts;
  if (!parts) return null;

  const open = new Map<string, VisitorForm>();
  for (const part of parts) {
    if (part.type !== formLifecyclePart || !("data" in part) || !isRecord(part.data)) continue;
    const request = part.data.inputRequest;
    if (!isRecord(request) || typeof request.id !== "string") continue;
    if (part.data.action === "updated" && request.status !== "open") open.delete(request.id);
    if (part.data.action === "created") {
      const form = readForm(request);
      if (form) open.set(form.id, form);
    }
  }
  if (!open.size) return null;
  return (
    <div className="max-h-[50%] overflow-y-auto p-3">
      {Array.from(
        open.values(),
        (request) => <AnswerForm key={request.id} api={api} request={request} />,
      )}
    </div>
  );
}

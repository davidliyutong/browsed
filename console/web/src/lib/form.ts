import type { FormEvent } from "react";

/**
 * Reads a submitted form's named fields.
 * Credential inputs stay uncontrolled so password managers write straight into the DOM safely.
 */
export function formValues(e: FormEvent): Record<string, string> {
  const out: Record<string, string> = {};
  new FormData(e.currentTarget as HTMLFormElement).forEach((v, k) => {
    if (typeof v === "string") out[k] = v;
  });
  return out;
}

/** "123 456" / "123-456" -> "123456" */
export const digits = (s = "") => s.replace(/\D/g, "");

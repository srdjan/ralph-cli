#!/usr/bin/env -S deno run -A
import { ralphCmd } from "./ralph_cmd.ts";

export type Exit = { readonly code: number };

if (import.meta.main) {
  try {
    const { code } = await ralphCmd(Deno.args);
    Deno.exit(code);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    Deno.exit(1);
  }
}

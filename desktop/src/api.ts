import { invoke } from "@tauri-apps/api/core";

/** Run an allowlisted `suit` command and get its JSON document. */
export function suit(args: string[]): Promise<unknown> {
  return invoke("suit", { args });
}

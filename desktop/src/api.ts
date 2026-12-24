import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Run an allowlisted `suit` command and get its JSON document. */
export function suit(args: string[]): Promise<unknown> {
  return invoke("suit", { args });
}

/** While this is true, a close or quit is held and passed to `onQuit`. */
export function setUnsaved(unsaved: boolean): Promise<void> {
  return invoke("set_unsaved", { unsaved });
}

/** A held close or quit. */
export async function onQuit(run: () => void): Promise<void> {
  await listen("quit-requested", run);
}

export function quit(): Promise<void> {
  return invoke("quit");
}

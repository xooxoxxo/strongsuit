/** Text piped to a command (`suit note`, `suit describe`). */

/** All of stdin as UTF-8. Throws when it is over `maxBytes` or not UTF-8; neither message quotes the input. */
export async function readStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk as Buffer | string);
    size += bytes.length;
    if (size > maxBytes) throw new Error(`the input is over ${maxBytes / 1024} KiB`);
    chunks.push(bytes);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error("the input is not UTF-8 text");
  }
}

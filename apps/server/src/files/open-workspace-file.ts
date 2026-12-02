import { constants } from "node:fs";
import { open } from "node:fs/promises";
export * from "@dispatch/runner-utils/files/open-workspace-file";
/** A file Dispatch holds, opened to hand to an agent: any regular file. */
export async function openSourceFile(source: string) {
  const file = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Not a regular file.");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
export { realpath as realDirectory } from "node:fs/promises";

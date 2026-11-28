export { numberReleases, type VersionableRelease } from "../../../src/core/knowledge-release-version.js";

export function previewRepeatsTitle(markdown: string, title: string | undefined): boolean {
  if (!title) return false;
  const heading = /^\uFEFF?(?:[ \t]*\r?\n)* {0,3}#{1,6}[ \t]+([^\r\n]+)/.exec(markdown)?.[1];
  return heading?.replace(/[ \t]+#+[ \t]*$/, "").trim() === title.trim();
}

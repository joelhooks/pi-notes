export const brainPageExtensions = [".mdfx", ".svx"] as const;

export function isBrainPage(path: string) {
  return brainPageExtensions.some((extension) => path.endsWith(extension));
}

export function brainPageId(path: string) {
  const extension = brainPageExtensions.find((extension) => path.endsWith(extension));
  return extension ? path.slice(0, -extension.length) : path;
}

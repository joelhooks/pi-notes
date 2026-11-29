export const brainProductContext = Symbol("pi-notes:brain-product");

export const brainPageExtensions = [".mdfx", ".svx"] as const;

export function isBrainPage(path: string) {
  return brainPageExtensions.some((extension) => path.endsWith(extension));
}

export function mdfxModuleImportPath(workspaceRoot: string, sourcePath: string) {
  // Vite decodes the URL with decodeURI, which preserves escapes for @, +, comma and colon.
  const path = encodeURI(`${workspaceRoot}/${sourcePath}`).replaceAll("#", "%23").replaceAll("?", "%3F");
  return `/@fs${path}?import`;
}

export function brainPageId(path: string) {
  const extension = brainPageExtensions.find((extension) => path.endsWith(extension));
  return extension ? path.slice(0, -extension.length) : path;
}

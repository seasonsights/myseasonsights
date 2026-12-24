const API_BASE = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/+$/, "");

function resolveApiUrl(url) {
  if (url === "/api") return API_BASE;
  if (url.startsWith("/api/")) return `${API_BASE}${url.slice(4)}`;
  return url;
}

export async function requestJson(url, options = {}) {
  const response = await fetch(resolveApiUrl(url), {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body && !(options.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  let result = {};
  try {
    result = await response.json();
  } catch {
    if (response.ok) return result;
  }
  if (!response.ok) throw new Error(result.error || "The request could not be completed.");
  return result;
}

export async function downloadFile(url, filename) {
  const response = await fetch(resolveApiUrl(url), { credentials: "same-origin" });
  if (!response.ok) {
    let result = {};
    try {
      result = await response.json();
    } catch {
      result = {};
    }
    throw new Error(result.error || "The file could not be downloaded.");
  }

  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

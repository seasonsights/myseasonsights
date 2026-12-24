function resetUrlError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isLoopbackHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function createAdminPasswordResetUrl({
  configuredOrigin,
  requestOrigin,
  requestReferer,
  requestProtocol,
  requestHost,
  token,
  isProduction = false,
  allowedOrigins = null,
}) {
  const configured = configuredOrigin?.trim() || "";
  if (isProduction && !configured) {
    throw resetUrlError("PUBLIC_SITE_URL must be configured for password reset links.", "PUBLIC_SITE_URL_REQUIRED");
  }

  let refererOrigin = "";
  if (requestReferer) {
    try {
      refererOrigin = new URL(requestReferer).origin;
    } catch {
      throw resetUrlError("The password reset origin is invalid.", "PUBLIC_SITE_URL_INVALID");
    }
  }
  const candidateOrigin = configured || requestOrigin || refererOrigin || `${requestProtocol}://${requestHost}`;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(candidateOrigin);
  } catch {
    throw resetUrlError("The password reset origin is invalid.", "PUBLIC_SITE_URL_INVALID");
  }

  if (
    parsedOrigin.origin !== candidateOrigin ||
    (isProduction && parsedOrigin.protocol !== "https:") ||
    (isProduction && !allowedOrigins?.has(parsedOrigin.origin)) ||
    (!configured && !isProduction && (
      parsedOrigin.protocol !== "http:" || !isLoopbackHostname(parsedOrigin.hostname)
    ))
  ) {
    throw resetUrlError("The password reset origin is not allowed.", "PUBLIC_SITE_URL_NOT_ALLOWED");
  }

  const resetUrl = new URL("/admin/", parsedOrigin.origin);
  resetUrl.searchParams.set("resetToken", token);
  return resetUrl.toString();
}

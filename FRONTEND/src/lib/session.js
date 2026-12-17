export function tokenClaims(token) {
  try {
    const parts = token?.split(".")
    if (parts?.length !== 3) return null
    const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")))
    return typeof payload.id === "string" && Number.isFinite(payload.exp) ? payload : null
  } catch { return null }
}

export function validToken(token, now = Date.now()) {
  const claims = tokenClaims(token)
  return claims && claims.exp * 1000 > now ? token : null
}

export function getSessionToken() {
  return validToken(localStorage.getItem("token"))
}

export function getSessionUser() {
  if (!getSessionToken()) return null
  try { return JSON.parse(localStorage.getItem("user") || "null") } catch { return null }
}

export function clearSession() {
  for (const key of ["token", "user", "userData"]) localStorage.removeItem(key)
}

export function returnPath(value) {
  return typeof value === "string" && value.startsWith("/") && !/^\/[\\/]/.test(value)
    && !/^\/(?:signin|signup)(?:\/|[?#]|$)/i.test(value) ? value : "/"
}

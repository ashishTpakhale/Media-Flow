const BASE_URL = import.meta.env.VITE_BASE_URL || window.location.origin;

export { BASE_URL };

export const API_BASE_URL = `${BASE_URL}/api`;
export const SOCKET_URL = BASE_URL;

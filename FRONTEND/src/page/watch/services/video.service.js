import axios from "axios"

import { API_BASE_URL as API_BASE } from "../../../../config/config"

export const getWatchData = (id, token) => {
  const options = { headers: token ? { Authorization: `Bearer ${token}` } : {} }
  return Promise.all([
    axios.get(`${API_BASE}/videos/${id}`, options),
    axios.get(`${API_BASE}/videos/stream/${id}`, options),
    axios.get(`${API_BASE}/videos/${id}/recommend`, options).catch(() => null),
    token
      ? axios.get(`${API_BASE}/videos/${id}/likes`, {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null)
      : Promise.resolve(null),
  ])
}

export const likeVideo = (id, token) =>
  axios.post(
    `${API_BASE}/videos/like/${id}`,
    {},
    { headers: { Authorization: `Bearer ${token}` } }
  )

export const unlikeVideo = (id, token) =>
  axios.delete(`${API_BASE}/videos/like/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  })

/* ✅ ADD THIS */
export const getVideoLikes = (id, token) =>
  axios.get(`${API_BASE}/videos/${id}/likes`, {
    headers: { Authorization: `Bearer ${token}` },
  })

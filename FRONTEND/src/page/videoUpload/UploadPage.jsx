import { useState, useRef, useEffect } from "react"
import axios from "axios"
import { useNavigate } from "react-router-dom"
import { UploadCloud, X, Check, Loader2, AlertCircle } from "lucide-react"
import { socket, connectSocket, disconnectSocket } from "../../lib/socket"
import { getSessionToken, tokenClaims, clearSession } from "../../lib/session"
import { processingSnapshot, nextPollDelay } from "./processingStatus"
import { API_BASE_URL } from "../../../config/config"

const BASE_URL = `${API_BASE_URL}/videos`
const demoMode = import.meta.env.VITE_FREE_TIER_MODE === "true"
const uploadLimit = demoMode ? 100 * 1024 ** 2 : 5 * 1024 ** 3
const uploadLimitLabel = demoMode ? "100 MiB" : "5 GiB"

const VideoUpload = () => {
  const navigate = useNavigate()
  const token = getSessionToken()
  const trackingKey = "mediaflow:upload:" + (tokenClaims(token)?.id || "")
  const restoredId = sessionStorage.getItem(trackingKey)
  /* ---------------- STATE ---------------- */
  const [video, setVideo] = useState(null)
  const [thumbnail, setThumbnail] = useState(null)
  const [thumbnailPreview, setThumbnailPreview] = useState(null)
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [progress, setProgress] = useState(0)
  const [uploading, setUploading] = useState(() => Boolean(restoredId))
  const [status, setStatus] = useState(null)
  const [videoId, setVideoId] = useState(restoredId)
  const [serverStatus, setServerStatus] = useState(null)
  const [transferring, setTransferring] = useState(false)
  const [actionPending, setActionPending] = useState(false)
  const [uploadPhase, setUploadPhase] = useState("idle") // idle, uploading, processing, complete, failed
  const videoIdRef = useRef(restoredId)
  const syncRef = useRef(() => {})
  const syncEpoch = useRef(0)
  const [darkMode, setDarkMode] = useState(() => {
    const saved = localStorage.getItem("theme")
    return saved ? saved === "dark" : true
  })

  /* ---------------- REFS ---------------- */
  const videoRef = useRef()
  const thumbRef = useRef()
  const xhrRef = useRef()
  const attemptRef = useRef(null)


  /* ---------------- DARK MODE SYNC ---------------- */
  useEffect(() => {
    const root = document.documentElement
    if (darkMode) {
      root.classList.add("dark")
      localStorage.setItem("theme", "dark")
    } else {
      root.classList.remove("dark")
      localStorage.setItem("theme", "light")
    }
  }, [darkMode])

  // Socket events are invalidation hints. Only a fresh owner-scoped response changes processing state.
  useEffect(() => {
    if (!token || !videoId) return
    const controller = new AbortController()
    let timer
    let running = false
    let pending = false
    let failures = 0
    let lastSnapshot
    async function sync() {
      if (controller.signal.aborted) return
      if (running) { pending = true; return }
      clearTimeout(timer)
      running = true
      const epoch = syncEpoch.current
      let active = true
      try {
        const response = await axios.get(BASE_URL + "/" + encodeURIComponent(videoId) + "/status", {
          headers: { Authorization: "Bearer " + token },
          signal: controller.signal, timeout: 10000,
        })
        if (controller.signal.aborted || videoIdRef.current !== videoId || epoch !== syncEpoch.current) return
        failures = 0
        const snapshot = processingSnapshot(response.data.video)
        lastSnapshot = snapshot
        setServerStatus(response.data.video.status)
        if (!attemptRef.current?.transferring || response.data.video.status !== "UPLOADING") {
          setUploadPhase(snapshot.phase)
          setProgress(snapshot.progress)
          setStatus(snapshot.message)
          setUploading(snapshot.active)
          if (snapshot.phase === "cancelled") {
            if (attemptRef.current) attemptRef.current.cancelled = true
            xhrRef.current?.abort()
            setTransferring(false)
          }
        }
        active = snapshot.active
      } catch (error) {
        if (controller.signal.aborted || epoch !== syncEpoch.current) return
        if (error.response?.status === 401) {
          active = false
          clearSession()
          navigate("/signin", { replace: true, state: { from: "/upload" } })
        } else if (error.response?.status === 404) {
          if (attemptRef.current) attemptRef.current.cancelled = true
          xhrRef.current?.abort()
          setTransferring(false)
          setServerStatus("DELETED")
          setUploadPhase("cancelled")
          setStatus("Video was removed.")
          setUploading(false)
          active = false
        } else {
          failures++
          if (lastSnapshot?.active !== false && !attemptRef.current?.transferring) setStatus("Waiting to reconnect to processing status...")
        }
      } finally {
        running = false
        if (!controller.signal.aborted) {
          if (pending) { pending = false; void sync() }
          else if (active) timer = setTimeout(sync, nextPollDelay(failures))
        }
      }
    }
    syncRef.current = sync
    const onUpdate = data => { if (data.videoId === videoId) void sync() }
    socket.on("video:update", onUpdate)
    socket.on("connect", sync)
    window.addEventListener("focus", sync)
    window.addEventListener("online", sync)
    connectSocket()
    void sync()
    return () => {
      controller.abort()
      clearTimeout(timer)
      socket.off("video:update", onUpdate)
      socket.off("connect", sync)
      window.removeEventListener("focus", sync)
      window.removeEventListener("online", sync)
      disconnectSocket()
    }
  }, [token, videoId, navigate])

  /* ---------------- HELPERS ---------------- */
  const formatSize = (bytes) =>
    `${(bytes / (1024 * 1024)).toFixed(2)} MB`

  /* ---------------- VIDEO SELECT ---------------- */
  const handleVideo = (file) => {
    if (!file || !/\.(mp4|m4v|mov|qt|webm|mkv|avi)$/i.test(file.name)) {
      setStatus("Choose an MP4, MOV, WebM, MKV or AVI video")
      return
    }
    if (!file.size || file.size > uploadLimit) {
      setStatus("Choose a nonempty video up to " + uploadLimitLabel)
      return
    }
    setVideo(file)
    setStatus(null)
    setUploadPhase("idle")
    if (!title) {
      setTitle(file.name.replace(/\.[^/.]+$/, ""))
    }
  }

  /* ---------------- THUMBNAIL ---------------- */
  const handleThumbnail = (file) => {
    if (!file?.type.startsWith("image/")) {
      setStatus("⚠️ Please select a valid image file")
      return
    }
    setThumbnail(file)
    const reader = new FileReader()
    reader.onload = e => setThumbnailPreview(e.target.result)
    reader.readAsDataURL(file)
  }

  /* ---------------- UPLOAD TO S3 WITH PROGRESS REPORTING ---------------- */
  const uploadToS3 = (url, file, videoId, headers) =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhrRef.current = xhr

      let lastReportedProgress = 0

      xhr.upload.onprogress = async (e) => {
        if (e.lengthComputable && xhrRef.current === xhr && !attemptRef.current?.cancelled) {
          const progressPercent = Math.round((e.loaded / e.total) * 100)
          
          // Always update local UI immediately
          setProgress(progressPercent)
          

          // Report to backend every 5% or at 100%
          if (
            (progressPercent >= lastReportedProgress + 5 || progressPercent === 100) &&
            progressPercent !== lastReportedProgress
          ) {
            lastReportedProgress = progressPercent
            try {
              await axios.put(
                `${BASE_URL}/upload/progress/${videoId}`,
                { progress: progressPercent },
                { headers: { Authorization: `Bearer ${token}` } }
              )
            } catch {
              console.error("⚠️ Progress report failed:")
              // Don't fail the upload if progress reporting fails
            }
          }
        }
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve()
        } else {
          console.error("❌ Upload failed with status:", xhr.status)
          reject(new Error(`Upload failed with status ${xhr.status}`))
        }
      }
      
      xhr.onerror = () => {
        console.error("❌ Network error during upload")
        reject(new Error("Network error during upload"))
      }
      xhr.onabort = () => reject(new Error("Upload cancelled"))
      
      xhr.open("PUT", url)
      xhr.setRequestHeader("Content-Type", headers["Content-Type"])
      xhr.send(file)
    })

  /* ---------------- FALLBACK BACKEND UPLOAD ---------------- */
  const uploadToBackend = (videoId, file, headers) =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhrRef.current = xhr

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const percent = Math.round((e.loaded / e.total) * 100)
          setProgress(percent)
          setStatus(`Uploading... ${percent}%`)
        }
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve()
        } else {
          let errorMsg = `Server upload failed with status ${xhr.status}`
          try {
            const parsed = JSON.parse(xhr.responseText)
            if (parsed.message) errorMsg = parsed.message
          } catch {
            // Retain the generic status message if the proxy returns a non-JSON response.
          }
          reject(new Error(errorMsg))
        }
      }


      xhr.onerror = () => {
        reject(new Error("Network error during server upload"))
      }

      xhr.onabort = () => {
        reject(new Error("Upload cancelled"))
      }

      xhr.open("PUT", `${BASE_URL}/upload/direct-file/${videoId}`)
      xhr.setRequestHeader("Authorization", `Bearer ${token}`)
      xhr.setRequestHeader("Content-Type", headers["Content-Type"])
      xhr.send(file)
    })

  /* ---------------- SUBMIT ---------------- */
  const submit = async (e) => {
    e.preventDefault()
    if (!video || !title.trim()) {
      setStatus("⚠️ Please select a video and enter a title")
      return
    }

    const attempt = { cancelled: false, videoId: null, transferring: true }
    syncEpoch.current++
    attemptRef.current = attempt
    setTransferring(true)
    const cancelled = () => attempt.cancelled || attemptRef.current !== attempt
    try {
      setUploading(true)
      setProgress(0)
      setUploadPhase("uploading")
      setStatus("Initializing upload...")

      // Step 1: Initialize upload
      const form = new FormData()
      form.append("title", title.trim())
      form.append("description", description.trim())
      form.append("fileSize", video.size)
      form.append("mimeType", video.type)
      form.append("originalName", video.name)
      if (thumbnail) form.append("thumbnail", thumbnail)

      const init = await axios.post(
        `${BASE_URL}/upload/init`,
        form,
        { headers: { Authorization: `Bearer ${token}` } }
      )

      const { videoId: newVideoId, uploadUrl, uploadHeaders = { "Content-Type": video.type || "video/mp4" } } = init.data
      attempt.videoId = newVideoId
      if (cancelled()) {
        await cancelSession(newVideoId)
        return
      }
      setVideoId(newVideoId)
      videoIdRef.current = newVideoId
      sessionStorage.setItem(trackingKey, newVideoId)
      
      setStatus("Uploading video...")

      // Step 2: Upload to S3 with automatic fallback to server stream
      try {
        await uploadToS3(uploadUrl, video, newVideoId, uploadHeaders)
      } catch {
        if (cancelled()) return
        setStatus("Uploading via direct stream...")
        await uploadToBackend(newVideoId, video, uploadHeaders)
      }

      if (cancelled()) return
      setStatus("Finalizing upload...")
      setProgress(100)

      // Step 3: Complete upload
      const completion = () => axios.post(
        `${BASE_URL}/upload/complete`,
        { videoId: newVideoId },
        { headers: { Authorization: `Bearer ${token}` } }
      )
      try {
        await completion()
      } catch (error) {
        if (cancelled()) return
        if (error.response && error.response.status !== 503) throw error
        await completion()
      }
      if (cancelled()) return
      attempt.transferring = false
      syncEpoch.current++
      setTransferring(false)
      void syncRef.current()

    } catch (err) {
      if (cancelled()) return
      attempt.transferring = false
      setTransferring(false)
      syncEpoch.current++
      setUploadPhase("failed")
      setStatus(err.response?.data?.message || err.message || "Upload failed. Please try again.")
      setUploading(false)
      setProgress(0)
      void syncRef.current()
    }
  }

  /* ---------------- RESET ---------------- */
  const reset = () => {
    attemptRef.current = null
    videoIdRef.current = null
    syncEpoch.current++
    sessionStorage.removeItem(trackingKey)
    setServerStatus(null)
    setTransferring(false)
    setVideo(null)
    setThumbnail(null)
    setThumbnailPreview(null)
    setTitle("")
    setDescription("")
    setProgress(0)
    setUploading(false)
    setStatus(null)
    setVideoId(null)
    setUploadPhase("idle")
    if (videoRef.current) videoRef.current.value = ""
    if (thumbRef.current) thumbRef.current.value = ""
  }

  /* ---------------- CANCEL ---------------- */
  async function cancelSession(id) {
    await axios.post(`${BASE_URL}/${encodeURIComponent(id)}/cancel`, {}, {
      headers: { Authorization: `Bearer ${token}` },
    })
  }

  const cancel = async () => {
    setActionPending(true)
    const attempt = attemptRef.current
    if (attempt) { attempt.cancelled = true; attempt.transferring = false }
    syncEpoch.current++
    setTransferring(false)
    if (xhrRef.current) {
      xhrRef.current.abort()
    }
    setUploadPhase("failed")
    setStatus("Cancelling upload...")
    try {
      const id = videoIdRef.current || attempt?.videoId
      if (id) await cancelSession(id)
      setServerStatus("CANCELLED")
      setUploadPhase("cancelled")
      setUploading(false)
      setStatus("Upload cancelled")
      void syncRef.current()
    } catch (error) {
      setUploading(false)
      setStatus(error.response?.data?.message || "Could not cancel the upload. Try again.")
      void syncRef.current()
    } finally { setActionPending(false) }
  }

  const recover = async (retry) => {
    if (!videoIdRef.current || actionPending) return
    setActionPending(true)
    syncEpoch.current++
    setUploading(true)
    try {
      const id = videoIdRef.current
      const route = retry ? "/" + id + "/retry-processing" : "/upload/complete"
      await axios.post(BASE_URL + route, retry ? {} : { videoId: id }, {
        headers: { Authorization: "Bearer " + token },
      })
    } catch (error) {
      setStatus(error.response?.data?.message || "Could not resume processing.")
    } finally {
      setActionPending(false)
      void syncRef.current()
    }
  }

  /* ---------------- UI ---------------- */
  return (
    <div className="min-h-screen px-4 py-0 sm:px-6 lg:px-8 bg-neutral-50 dark:bg-neutral-950 text-neutral-900 dark:text-neutral-50 transition-colors duration-300">
      <div className="max-w-4xl mx-auto">

        {/* HEADER */}
        <header className="flex items-center justify-between mb-8 pb-6 border-b border-neutral-200 dark:border-neutral-800">
          <div>
            <h1 className="text-3xl font-bold tracking-tight bg-gradient-to-r from-neutral-900 to-neutral-600 dark:from-neutral-100 dark:to-neutral-400 bg-clip-text text-transparent">
              Upload Video
            </h1>
            <p className="text-sm text-neutral-500 dark:text-neutral-400 mt-1">
              New videos stay private until you publish them
            </p>
          </div>

          <button
            onClick={() => setDarkMode(prev => !prev)}
            className="group relative px-4 py-2 rounded-lg border border-neutral-300 dark:border-neutral-700 
                     bg-white dark:bg-neutral-900 hover:border-neutral-400 dark:hover:border-neutral-600 
                     transition-all duration-200 shadow-sm hover:shadow"
            aria-label="Toggle theme"
          >
            <span className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
              {darkMode ? "☀️ Light" : "🌙 Dark"}
            </span>
          </button>
        </header>

        <form
          onSubmit={submit}
          className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 
                   rounded-2xl p-6 sm:p-8 space-y-6 shadow-lg transition-colors duration-300"
        >

          {/* VIDEO PICKER */}
          <div>
            <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-3">
              Video File
            </label>
            <div
              onClick={() => !uploading && videoRef.current.click()}
              className={`relative border-2 border-dashed rounded-xl p-12 text-center transition-all duration-200
                       ${video 
                         ? 'border-emerald-400 dark:border-emerald-500 bg-emerald-50 dark:bg-emerald-950/20' 
                         : 'border-neutral-300 dark:border-neutral-700 hover:border-neutral-400 dark:hover:border-neutral-600 bg-neutral-50 dark:bg-neutral-950/50'
                       }
                       ${uploading ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-neutral-100 dark:hover:bg-neutral-900/50'}`}
            >
              {video ? (
                <div className="flex flex-col items-center">
                  <Check className="mb-3 text-emerald-600 dark:text-emerald-400" size={40} strokeWidth={2.5} />
                  <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
                    {video.name}
                  </p>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
                    {formatSize(video.size)}
                  </p>
                </div>
              ) : (
                <div className="flex flex-col items-center">
                  <UploadCloud className="mb-3 text-neutral-400 dark:text-neutral-500" size={40} strokeWidth={1.5} />
                  <p className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
                    Click to select video
                  </p>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">
                    MP4, MOV, AVI • Max {uploadLimitLabel}
                  </p>
                </div>
              )}
              <input
                ref={videoRef}
                type="file"
                accept=".mp4,.m4v,.mov,.qt,.webm,.mkv,.avi"
                hidden
                disabled={uploading}
                onChange={e => handleVideo(e.target.files[0])}
              />
            </div>
          </div>

          {/* TITLE */}
          <div>
            <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-2">
              Title *
            </label>
            <input
              value={title}
              onChange={e => setTitle(e.target.value)}
              disabled={uploading}
              placeholder="Enter video title..."
              className="w-full bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 
                       rounded-lg px-4 py-3 text-sm placeholder:text-neutral-400 dark:placeholder:text-neutral-600
                       focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-neutral-100 
                       focus:border-transparent transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>

          {/* DESCRIPTION */}
          <div>
            <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-2">
              Description
            </label>
            <textarea
              value={description}
              onChange={e => setDescription(e.target.value)}
              disabled={uploading}
              rows={4}
              placeholder="Tell viewers about your video..."
              className="w-full bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 
                       rounded-lg px-4 py-3 text-sm resize-none placeholder:text-neutral-400 dark:placeholder:text-neutral-600
                       focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-neutral-100 
                       focus:border-transparent transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>

          {/* THUMBNAIL */}
          <div>
            <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-2">
              Thumbnail (Optional)
            </label>
            <div className="flex items-start gap-4">
              <input
                ref={thumbRef}
                type="file"
                accept="image/jpeg,image/png,image/gif,image/webp"
                disabled={uploading}
                onChange={e => handleThumbnail(e.target.files[0])}
                className="flex-1 text-sm text-neutral-600 dark:text-neutral-400
                         file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0
                         file:text-sm file:font-medium file:cursor-pointer
                         file:bg-neutral-100 dark:file:bg-neutral-800 
                         file:text-neutral-700 dark:file:text-neutral-300
                         hover:file:bg-neutral-200 dark:hover:file:bg-neutral-700
                         file:transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              />
              {thumbnailPreview && (
                <div className="relative group">
                  <img
                    src={thumbnailPreview}
                    alt="Thumbnail preview"
                    className="w-32 h-18 object-cover rounded-lg border border-neutral-300 dark:border-neutral-700"
                  />
                  {!uploading && (
                    <button
                      type="button"
                      onClick={() => {
                        setThumbnail(null)
                        setThumbnailPreview(null)
                        if (thumbRef.current) thumbRef.current.value = ""
                      }}
                      className="absolute -top-2 -right-2 p-1 rounded-full bg-red-500 text-white 
                               opacity-0 group-hover:opacity-100 transition-opacity shadow-lg"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* PROGRESS BAR - Enhanced with better visual feedback */}
          {uploading && (
            <div className="space-y-3 p-5 bg-gradient-to-br from-neutral-50 to-neutral-100 dark:from-neutral-950/50 dark:to-neutral-900/50 rounded-xl border border-neutral-200 dark:border-neutral-800 shadow-sm">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  {uploadPhase === "processing" ? (
                    <div className="relative">
                      <Loader2 className="animate-spin text-blue-600 dark:text-blue-400" size={20} strokeWidth={2.5} />
                      <div className="absolute inset-0 animate-ping">
                        <Loader2 className="text-blue-600/30 dark:text-blue-400/30" size={20} strokeWidth={2.5} />
                      </div>
                    </div>
                  ) : (
                    <Loader2 className="animate-spin text-neutral-600 dark:text-neutral-400" size={20} strokeWidth={2.5} />
                  )}
                  <div>
                    <p className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                      {uploadPhase === "uploading" && progress < 100 && "Uploading..."}
                      {uploadPhase === "uploading" && progress === 100 && "Upload Complete!"}
                      {uploadPhase === "processing" && "Processing Video..."}
                    </p>
                    <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
                      {uploadPhase === "uploading" && "This may take a few moments"}
                      {uploadPhase === "processing" && "Converting and optimizing"}
                    </p>
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-2xl font-bold font-mono text-neutral-900 dark:text-neutral-100">
                    {progress}%
                  </p>
                  {video && (
                    <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
                      {formatSize(video.size)}
                    </p>
                  )}
                </div>
              </div>
              
              {/* Progress bar with animation */}
              <div className="relative h-3 bg-neutral-200 dark:bg-neutral-800 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-500 ease-out ${
                    uploadPhase === "processing"
                      ? "bg-gradient-to-r from-blue-500 via-blue-600 to-blue-500 animate-pulse"
                      : "bg-gradient-to-r from-neutral-900 via-neutral-800 to-neutral-700 dark:from-neutral-100 dark:via-neutral-200 dark:to-neutral-300"
                  }`}
                  style={{ width: `${progress}%` }}
                >
                  {/* Shine effect */}
                  <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/20 to-transparent animate-shimmer" 
                       style={{ 
                         backgroundSize: '200% 100%',
                         animation: 'shimmer 2s infinite'
                       }} 
                  />
                </div>
              </div>

              {/* Upload speed indicator (optional) */}
              {uploadPhase === "uploading" && progress > 0 && progress < 100 && (
                <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
                  <span>Uploading to cloud storage</span>
                  <span className="font-mono">{progress}/100</span>
                </div>
              )}
            </div>
          )}

          {/* STATUS MESSAGE - Enhanced with better styling */}
          {status && (
            <div className={`p-4 rounded-xl border-2 ${
              uploadPhase === "failed"
                ? 'bg-red-50 dark:bg-red-950/20 border-red-300 dark:border-red-800'
                : uploadPhase === "complete"
                ? 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-300 dark:border-emerald-800'
                : 'bg-blue-50 dark:bg-blue-950/20 border-blue-300 dark:border-blue-800'
            }`}>
              <p className={`text-sm font-medium flex items-center gap-2 ${
                uploadPhase === "failed"
                  ? 'text-red-700 dark:text-red-400'
                  : uploadPhase === "complete"
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-blue-700 dark:text-blue-400'
              }`}>
                {uploadPhase === "complete" && <Check size={18} strokeWidth={2.5} />}
                {uploadPhase === "failed" && <AlertCircle size={18} strokeWidth={2.5} />}
                {uploadPhase === "uploading" && <Loader2 className="animate-spin" size={18} strokeWidth={2.5} />}
                {uploadPhase === "processing" && <Loader2 className="animate-spin" size={18} strokeWidth={2.5} />}
                {status}
              </p>
            </div>
          )}

          {/* ACTIONS */}
          <div className="flex justify-end gap-3 pt-4 border-t border-neutral-200 dark:border-neutral-800">
            <button
              type="button"
              onClick={cancel}
              disabled={actionPending || (!uploading && serverStatus !== "UPLOADING" && serverStatus !== "PROCESSING")}
              className="px-6 py-2.5 text-sm font-medium rounded-lg
                       bg-neutral-100 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-300
                       hover:bg-neutral-200 dark:hover:bg-neutral-700 
                       disabled:opacity-50 disabled:cursor-not-allowed
                       transition-all duration-200"
            >
              Cancel
            </button>
            {serverStatus === "PROCESSING_FAILED" && <button type="button" disabled={actionPending} onClick={() => recover(true)}
              className="px-5 py-2 rounded-lg border">Retry processing</button>}
            {serverStatus === "UPLOADING" && !transferring && <button type="button" disabled={actionPending} onClick={() => recover(false)}
              className="px-5 py-2 rounded-lg border">Finish uploaded file</button>}
            {["READY", "CANCELLED", "DELETED", "UPLOAD_FAILED"].includes(serverStatus) && <button type="button" onClick={reset}
              className="px-5 py-2 rounded-lg border">Upload another video</button>}
            <button
              type="submit"
              disabled={!video || !title.trim() || uploading || Boolean(videoId)}
              className="px-8 py-2.5 text-sm font-medium rounded-lg
                       bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900
                       hover:bg-neutral-800 dark:hover:bg-neutral-200
                       disabled:opacity-50 disabled:cursor-not-allowed
                       transition-all duration-200 shadow-sm hover:shadow-md
                       flex items-center gap-2"
            >
              {uploading ? (
                <>
                  <Loader2 className="animate-spin" size={16} />
                  Uploading...
                </>
              ) : (
                <>
                  <UploadCloud size={16} />
                  Upload Video
                </>
              )}
            </button>
          </div>

        </form>
      </div>
      {/* Add shimmer animation CSS */}
      <style>{`
        @keyframes shimmer {
          0% { background-position: -200% 0; }
          100% { background-position: 200% 0; }
        }
      `}</style>
    </div>
  )
}

export default VideoUpload

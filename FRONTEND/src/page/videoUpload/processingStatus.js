const stages = {
  UPLOAD_VERIFIED: ["Waiting for processing...", 0],
  RETRY_QUEUED: ["Waiting for processing retry...", 0],
  DOWNLOAD: ["Downloading from storage...", 20],
  TRANSCODE: ["Transcoding to HLS...", 40],
  UPLOAD: ["Uploading processed files...", 70],
  RETRYING: ["Waiting for automatic retry...", 0],
  FINALIZE: ["Finalizing...", 95],
}

export function processingSnapshot(video) {
  if (video.status === "UPLOADING") return {
    phase: "uploading", progress: Math.min(99, video.uploadProgress || 0), active: true,
    message: "Upload session pending. Finish the upload if the file was transferred, or cancel and upload again.",
  }
  if (video.status === "PROCESSING") {
    const [message, progress] = stages[video.processingStage] || ["Processing video...", 0]
    return { phase: "processing", progress, active: true, message }
  }
  if (video.status === "READY") return {
    phase: "complete", progress: 100, active: false, message: "Video uploaded and processed successfully",
  }
  if (video.status === "CANCELLED" || video.status === "DELETED") return {
    phase: "cancelled", progress: 0, active: false, message: "Video upload was cancelled or removed.",
  }
  return {
    phase: "failed", progress: 0, active: false,
    message: video.status === "PROCESSING_FAILED" ? "Video processing failed. You can retry processing." : "Upload failed.",
  }
}

export function nextPollDelay(failures) {
  return Math.min(15000, 3000 * 2 ** Math.min(failures, 3))
}

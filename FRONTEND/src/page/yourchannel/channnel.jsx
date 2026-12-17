import  { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, Video, Upload } from 'lucide-react';
import { useNavigate } from "react-router-dom";
import { socket, connectSocket, disconnectSocket } from "../../lib/socket";
import { API_BASE_URL } from '../../../config/config';
import { getHeaders } from './auth';
import Header from './Header';
import StatsSection from './StatsSection';
import VideosGrid from './VideosGrid';
import EditModal from './EditModal';
import AboutModal from './AboutModal';
import EditChannelModal from './EditChannelModal';

const ChannelPage = () => {
  const navigate = useNavigate();
  const requestSequence = useRef(0);
  const invalidateRequests = useCallback(() => { requestSequence.current++; }, []);
  const [videos, setVideos] = useState([]);
  const [subscriberCount, setSubscriberCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [aboutModalOpen, setAboutModalOpen] = useState(false);
  const [selectedVideo, setSelectedVideo] = useState(null);
  const [thumbnailFile, setThumbnailFile] = useState(null);
  const [thumbnailPreview, setThumbnailPreview] = useState(null);
  const [updating, setUpdating] = useState(false);
  const [aboutData, setAboutData] = useState(null);
  const [channelId, setChannelId] = useState(null);
  const [openEdit, setOpenEdit] = useState(false);
  const [channelData, setChannelData] = useState(null);

  const [editForm, setEditForm] = useState({
    title: "",
    description: "",
    visibility: "private",
    publishNow: false,
    tags: ""
  });

  // --- Handlers (Logic Unchanged) ---
  const handleEditClick = (video) => {
    setSelectedVideo(video);
    setThumbnailFile(null);
    setThumbnailPreview(null);

    setEditForm({
      title: video.title || "",
      description: video.description || "",
      visibility: video.visibility?.toLowerCase() || "private",
      publishNow: false,
      tags: video.tags?.join(", ") || ""
    });

    setEditModalOpen(true);
  };

  const handleEditChange = (e) => {
    const { name, value, checked, type } = e.target;
    setEditForm((prev) => ({
      ...prev,
      [name]: type === "checkbox" ? checked : value
    }));
  };

  const handleSaveVideoDetails = async () => {
    try {
      setUpdating(true);

      const response = await fetch(
        `${API_BASE_URL}/videos/${selectedVideo.id}`,
        {
          method: "PUT",
          headers: getHeaders(),
          body: JSON.stringify({
            title: editForm.title,
            description: editForm.description,
            ...(selectedVideo.status === "READY" && editForm.visibility !== selectedVideo.visibility.toLowerCase() && { visibility: editForm.visibility }),
            ...(editForm.publishNow && { scheduledAt: null })
          })
        }
      );

      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.message || "Update failed");
      }

      alert("Video updated successfully!");
      setEditModalOpen(false);
      loadVideos();
    } catch (err) {
      console.error(err);
      alert(err.message || "Failed to update video");
    } finally {
      setUpdating(false);
    }
  };

  const loadSubscriberCount = useCallback(async () => {
    if (!channelId) return;

    try {
      const response = await fetch(`${API_BASE_URL}/subscribers/${channelId}`);
      const data = await response.json();

      setSubscriberCount(data.subscribers || 0);
    } catch (error) {
      console.error('Error loading subscriber count:', error);
    }
  }, [channelId]);

  const loadVideos = useCallback(async () => {
    const sequence = ++requestSequence.current;
    try {
      const response = await fetch(`${API_BASE_URL}/my-videos`, {
        headers: getHeaders(), signal: AbortSignal.timeout(4500)
      });

      if (!response.ok) throw new Error('Failed to load videos');

      const data = await response.json();
      if (sequence === requestSequence.current) setVideos(data.videos || []);
    } catch (error) {
      console.error('Error loading videos:', error);
      // Retain the last successful owner list during a transient failure.
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, []);

  const loadAboutData = useCallback(async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/aboutme`, {
        headers: getHeaders()
      });
      
      if (!response.ok) throw new Error('Failed to load about info');
      
      const data = await response.json();
      setAboutData(data);
       setChannelData(data.data);
       setChannelId(data.data?.id);
    } catch (error) {
      console.error('Error loading about info:', error);
    }
  }, []);

  useEffect(() => {
    void loadAboutData();
  }, [loadAboutData]);

  useEffect(() => { void loadSubscriberCount(); }, [loadSubscriberCount]);
  useEffect(() => {
    void loadVideos();
    const refresh = () => { void loadVideos(); };
    socket.on("video:update", refresh);
    socket.on("connect", refresh);
    window.addEventListener("focus", refresh);
    connectSocket();
    const timer = setInterval(refresh, 5000);
    return () => {
      invalidateRequests();
      clearInterval(timer);
      socket.off("video:update", refresh);
      socket.off("connect", refresh);
      window.removeEventListener("focus", refresh);
      disconnectSocket();
    };
  }, [loadVideos, invalidateRequests]);

  const handleThumbnailChange = (e) => {
    const file = e.target.files[0];
    if (file) {
      setThumbnailFile(file);
      const reader = new FileReader();
      reader.onloadend = () => {
        setThumbnailPreview(reader.result);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleUpdateThumbnail = async (e) => {
    e.preventDefault();
    
    if (!thumbnailFile) {
      alert('Please select a thumbnail image');
      return;
    }
    
    setUpdating(true);
    
    try {
      const formData = new FormData();
      formData.append('thumbnail', thumbnailFile);
      
      const authToken = localStorage.getItem('token');
      const response = await fetch(`${API_BASE_URL}/thumbnail/${selectedVideo.id}`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${authToken}`
        },
        body: formData
      });
      
      if (!response.ok) throw new Error('Failed to update thumbnail');
      
      alert('Thumbnail updated successfully!');
      setEditModalOpen(false);
      loadVideos();
    } catch (error) {
      console.error('Error updating thumbnail:', error);
      alert('Failed to update thumbnail. Please try again.');
    } finally {
      setUpdating(false);
    }
  };

  const handleRemoveThumbnail = async () => {
    if (!confirm('Are you sure you want to remove this thumbnail?')) return;
    
    setUpdating(true);
    
    try {
      const response = await fetch(`${API_BASE_URL}/thumbnail/${selectedVideo.id}`, {
        method: 'DELETE',
        headers: getHeaders()
      });
      
      if (!response.ok) throw new Error('Failed to remove thumbnail');
      
      alert('Thumbnail removed successfully!');
      setEditModalOpen(false);
      loadVideos();
    } catch (error) {
      console.error('Error removing thumbnail:', error);
      alert('Failed to remove thumbnail. Please try again.');
    } finally {
      setUpdating(false);
    }
  };

  const handleAboutClick = async () => {
    setAboutModalOpen(true);
    await loadAboutData();
  };

  // --- Render ---
  return (
    <div className="min-h-screen bg-black text-white selection:bg-white selection:text-black">
      <Header 
        aboutData={aboutData}
        subscriberCount={subscriberCount}
        handleAboutClick={handleAboutClick}
        handleSettingsClick={() => setOpenEdit(true)}
      />

      <main className="max-w-7xl mx-auto px-6 py-10 space-y-10">
        
        {/* Stats Section */}
        <StatsSection 
          subscriberCount={subscriberCount}
          videosCount={videos.length}
        />

        {/* Videos Header & Actions */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-800 pb-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight text-white">
              Your Videos
            </h2>
            <p className="text-zinc-500 text-sm mt-1">
              Manage your content and performance metrics.
            </p>
          </div>

          <button
            onClick={loadVideos}
            disabled={loading}
            className="flex items-center justify-center gap-2 px-5 py-2.5 rounded-md bg-white text-black font-medium hover:bg-gray-200 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Data</span>
          </button>
        </div>

        {/* Content Area */}
        {loading ? (
          // Simple Loading Skeleton
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="aspect-video bg-zinc-900 rounded-xl animate-pulse" />
            ))}
          </div>
        ) : videos.length === 0 ? (
          // Empty State
          <div className="flex flex-col items-center justify-center py-24 border border-dashed border-zinc-800 rounded-2xl bg-zinc-900/20">
            <div className="w-16 h-16 bg-zinc-900 rounded-full flex items-center justify-center mb-4">
              <Video className="w-8 h-8 text-zinc-500" />
            </div>
            <h3 className="text-xl font-semibold text-white">No videos yet</h3>
            <p className="text-zinc-400 mt-2 max-w-sm text-center">
              Start sharing your story with the world. Upload your first video to get started.
            </p>
            <button onClick={() => navigate("/upload")} className="mt-6 px-6 py-2.5 bg-white text-black rounded-md font-medium hover:bg-gray-200 transition-colors flex items-center gap-2">
              <Upload className="w-4 h-4" />
              Upload Video
            </button>
          </div>
        ) : (
          // Videos Grid
          <VideosGrid 
            loading={false}
            videos={videos}
            handleEditClick={handleEditClick}
            onRefresh={loadVideos}
          />
        )}
      </main>

      {/* Modals */}
      <EditModal 
        editModalOpen={editModalOpen}
        setEditModalOpen={setEditModalOpen}
        selectedVideo={selectedVideo}
        thumbnailPreview={thumbnailPreview}
        handleThumbnailChange={handleThumbnailChange}
        handleUpdateThumbnail={handleUpdateThumbnail}
        handleRemoveThumbnail={handleRemoveThumbnail}
        updating={updating}
        editForm={editForm}
        handleEditChange={handleEditChange}
        handleSaveVideoDetails={handleSaveVideoDetails}
      />

      <AboutModal 
        aboutModalOpen={aboutModalOpen}
        setAboutModalOpen={setAboutModalOpen}
        aboutData={aboutData}
      />

      {openEdit && (
        <EditChannelModal
          user={channelData}
          onClose={() => setOpenEdit(false)}
          onUpdated={updatedUser => setChannelData(updatedUser)}
        />
      )}
    </div>
  );
};

export default ChannelPage;

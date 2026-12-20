import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import VideoCard from "../home/VideoCard"
import { API_BASE_URL } from "../../../config/config";
import  { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";



const ChannelPageview = () => {
  const { channelId } = useParams();
  const navigate = useNavigate();

  const [channel, setChannel] = useState(null);
  const [videos, setVideos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("home");

  const [isSubscribed, setIsSubscribed] = useState(false);
  const [subscriberCount, setSubscriberCount] = useState(0);
  const [subLoading, setSubLoading] = useState(false);

  const authHeaders = useCallback(() => ({
    Authorization: `Bearer ${localStorage.getItem("token")}`,
    "Content-Type": "application/json",
  }), []);

  /* ---------------- FETCH CHANNEL ---------------- */
  const fetchChannel = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/channel/${channelId}`);
      if (!res.ok) throw new Error("Channel unavailable");
      const data = await res.json();

      setChannel(data.channel);
      setVideos(data.videos);
      setSubscriberCount(data.channel.subscriberCount || 0);
    } catch {
      console.error("Request failed");
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  /* ---------------- SUBSCRIPTION STATUS ---------------- */
  const fetchSubscriptionStatus = useCallback(async () => {
    if (!localStorage.getItem("token")) return;
    try {
      const res = await fetch(
        `${API_BASE_URL}/subscribe/check/${channelId}`,
        { headers: authHeaders() }
      );
      const data = await res.json();
      setIsSubscribed(data.subscribed);
    } catch {
      console.error("Request failed");
    }
  }, [channelId, authHeaders]);

  useEffect(() => {
    void fetchChannel();
    void fetchSubscriptionStatus();
  }, [fetchChannel, fetchSubscriptionStatus]);

  /* ---------------- SUBSCRIBE / UNSUBSCRIBE ---------------- */
  const handleSubscribe = async () => {
    if (!localStorage.getItem("token")) {
      navigate("/signin");
      return;
    }
    if (subLoading) return;

    setSubLoading(true);
    const prevSubscribed = isSubscribed;

    // optimistic UI
    setIsSubscribed(!prevSubscribed);
    setSubscriberCount((prev) =>
      prevSubscribed ? Math.max(prev - 1, 0) : prev + 1
    );

    try {
      const response = await fetch(`${API_BASE_URL}/subscribe/${channelId}`, {
        method: prevSubscribed ? "DELETE" : "POST",
        headers: authHeaders(),
      });
      if (!response.ok) throw new Error("Subscription update failed");
    } catch {
      console.error("Request failed");

      // rollback on error
      setIsSubscribed(prevSubscribed);
      setSubscriberCount((prev) =>
        prevSubscribed ? prev + 1 : Math.max(prev - 1, 0)
      );
    } finally {
      setSubLoading(false);
    }
  };

  const formatNumber = (num) => {
    if (!num) return 0;
    if (num >= 1e6) return (num / 1e6).toFixed(1) + "M";
    if (num >= 1e3) return (num / 1e3).toFixed(1) + "K";
    return num;
  };

  if (loading) {
    return (
      <div className="mf-empty" role="status">
        Loading channel...
      </div>
    );
  }

  if (!channel) {
    return (
      <div className="mf-empty" role="status">
        Channel not found
      </div>
    );
  }

  return (
    <div className="mf-workspace">
      <div className="mf-channel-banner" aria-hidden="true">
        {channel.banner && <img src={channel.banner} alt="" />}
      </div>
      <header className="mf-channel-header">
        <Avatar className="size-16 sm:size-22">
          <AvatarImage src={channel.avatar} />
          <AvatarFallback>{channel.name?.[0]?.toUpperCase() || "C"}</AvatarFallback>
        </Avatar>
        <div>
          <h1 className="mf-workspace-title">{channel.name}</h1>
          <p>{formatNumber(subscriberCount)} subscribers · {formatNumber(channel.totalViews)} views</p>
        </div>
        <button type="button" className={`mf-button ${isSubscribed ? "" : "mf-button-primary"}`}
          onClick={handleSubscribe} disabled={subLoading} aria-pressed={isSubscribed}>
          {subLoading ? "Updating…" : isSubscribed ? "Subscribed" : "Subscribe"}
        </button>
      </header>
      <div className="mf-tabs" role="group" aria-label="Channel sections">
        {["home", "videos", "about"].map(tab => (
          <button key={tab} type="button" onClick={() => setActiveTab(tab)} aria-pressed={activeTab === tab}>
            {tab}
          </button>
        ))}
      </div>
      {activeTab === "about" ? (
        <section className="mf-channel-about">
          <h2>About this channel</h2>
          <p>{channel.bio || "No description provided."}</p>
          <p>Joined on {new Date(channel.joinedAt).toDateString()}</p>
          <p>{formatNumber(channel.totalVideos)} videos uploaded</p>
          <p>{formatNumber(channel.totalViews)} total views</p>
        </section>
      ) : (
        <section className="mf-recent">
          <div className="mf-section-heading"><h2>{activeTab === "home" ? "Latest videos" : "All videos"}</h2></div>
          {videos.length ? (
            <div className="mf-grid">
              {(activeTab === "home" ? videos.slice(0, 6) : videos).map(video => <VideoCard key={video.id} video={video} />)}
            </div>
          ) : <p className="mf-empty">No public videos yet.</p>}
        </section>
      )}
    </div>
  )
}

export default ChannelPageview

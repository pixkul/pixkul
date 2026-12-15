import { useEffect, useState } from "react";
import { mediaUrl, fetchPlaybackStatus } from "../api";

// returns { src, state } with state "ready" | "preparing" | "failed".
export function usePlayableVideo(item) {
  const isVideo = !!item && item.file_type === "video";
  const [state, setState] = useState(isVideo ? "checking" : "ready");
  useEffect(() => {
    if (!item || !isVideo) { setState("ready"); return undefined; }
    let stopped = false;
    let timer = null;
    setState("checking");
    const ask = () => {
      fetchPlaybackStatus(item.id)
        .then((r) => {
          if (stopped) return;
          if (r.status === "direct" || r.status === "ready") setState("ready");
          else if (r.status === "failed") setState("failed");
          else { setState("preparing"); timer = setTimeout(ask, 2000); }
        })
        .catch(() => { if (!stopped) setState("ready"); }); // older server: just try the file
    };
    ask();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [item && item.id, isVideo]); // eslint-disable-line react-hooks/exhaustive-deps
  return { src: item && state === "ready" ? mediaUrl(item.id) : null, state };
}

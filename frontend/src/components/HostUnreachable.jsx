import { useState, useEffect, useRef } from "react";
import { getServerOverride, setServerOverride, fetchNetworkInfo } from "../api";

/*
  Global "Host Unreachable" overlay -- shown by App.jsx whenever
  api.js's connectivity wrapper detects a fetch failure anywhere in
  the app, on any tab. Reuses the exact same warning-banner styling
  already established in the Configuration tab (see config-unhealthy-*
  classes in styles.css) for a consistent visual language, rather than
  inventing a new one.

  This only helps for a MID-SESSION disconnect -- the app was already
  loaded and working, then the connection broke (IP changed, server
  restarted, network switched). It deliberately does not attempt to
  solve a cold launch into an already-dead saved address; that would
  need a service worker, which browsers only allow over HTTPS or the
  browsing device's own localhost -- neither applies when accessing
  PixKul from a phone over its LAN IP.

  Renders as an overlay ON TOP of whatever was already on screen, not
  a full-page replacement -- once reconnected, the underlying tab's
  state (whatever photos/tree/memory was open) is exactly as it was,
  no reload needed.
*/
export default function HostUnreachable({ onReconnected }) {
  const [phase, setPhase] = useState("retrying"); // "retrying" | "prompt" | "connecting" | "error"
  const [inputValue, setInputValue] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef(null);

  // Brief automatic retry against the CURRENT address first -- handles
  // a short blip (WiFi hiccup, server mid-restart) without immediately
  // asking the user to do anything. The manual input is always visible
  // regardless, so nobody has to wait through this if they already
  // know a new address.
  useEffect(() => {
    const attemptRetry = async () => {
      if (retryCountRef.current >= 3) {
        setPhase("prompt");
        return;
      }
      retryCountRef.current += 1;
      try {
        await fetchNetworkInfo();
        onReconnected();
      } catch {
        retryTimerRef.current = setTimeout(attemptRetry, 2500);
      }
    };
    retryTimerRef.current = setTimeout(attemptRetry, 1500);
    return () => retryTimerRef.current && clearTimeout(retryTimerRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleReconnect = async () => {
    if (!inputValue.trim()) return;
    setPhase("connecting");
    setErrorMsg("");
    const previousOverride = getServerOverride();
    setServerOverride(inputValue.trim());
    try {
      await fetchNetworkInfo();
      onReconnected();
    } catch (e) {
      setServerOverride(previousOverride); // don't leave a broken address saved
      setErrorMsg(`Still can't reach ${inputValue.trim()} -- check the address and try again.`);
      setPhase("prompt");
    }
  };

  const handleRetrySameAddress = async () => {
    setPhase("connecting");
    setErrorMsg("");
    try {
      await fetchNetworkInfo();
      onReconnected();
    } catch {
      setErrorMsg("Still unreachable at the current address.");
      setPhase("prompt");
    }
  };

  return (
    <div className="host-unreachable-overlay">
      <div className="host-unreachable-card config-unhealthy-warning">
        <strong>⚠ Host is unreachable</strong>
        <p className="config-hint">
          {phase === "retrying" && "Checking the connection..."}
          {phase === "connecting" && "Connecting..."}
          {(phase === "prompt" || phase === "error") &&
            "PixKul's server can't be reached right now -- it may have moved to a new address, or the network changed. Enter its current address below, or try again if this might just be a brief blip."}
        </p>
        {errorMsg && <p className="host-unreachable-error">{errorMsg}</p>}
        {phase !== "retrying" && (
          <div className="config-unhealthy-row">
            <input
              className="host-unreachable-input"
              type="text"
              placeholder="e.g. 192.168.1.42 or 192.168.1.42:8000"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") handleReconnect(); }}
              disabled={phase === "connecting"}
            />
            <button onClick={handleReconnect} disabled={phase === "connecting" || !inputValue.trim()}>
              {phase === "connecting" ? "Connecting..." : "Reconnect"}
            </button>
            <button onClick={handleRetrySameAddress} disabled={phase === "connecting"}>
              Retry Same Address
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

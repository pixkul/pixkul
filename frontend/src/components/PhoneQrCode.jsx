import { useEffect, useState } from "react";
import { fetchPhoneQr, phoneQrSvgUrl } from "../api";

// Small on the page; a click doubles it for scanning (about 8 cm on a laptop).
export default function PhoneQrCode({ size = 150, showAddress = false }) {
  const [big, setBig] = useState(false); // click to enlarge
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(null);
  const [stamp] = useState(() => Date.now());
  // the picture failed (segno missing after an update without the installer): say so, keep the address.
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => { fetchPhoneQr().then(setInfo).catch((e) => setError(e.message)); }, []);
  if (error) return <p className="config-hint">{error}</p>;
  return (
    <div className="phone-qr" style={{ display: "flex", gap: "16px", alignItems: "center", flexWrap: "wrap" }}>
      {imgFailed ? (
        <p className="config-hint" style={{ maxWidth: `${size}px` }}>
          The QR picture could not be made (the QR code library may be missing: run the installer again, or
          pip install -r requirements.txt). Type the address below in the phone app instead.
        </p>
      ) : (
        <img src={`${phoneQrSvgUrl()}?t=${stamp}`} alt="QR code to connect the PixKul phone app"
          width={big ? size * 2 : size} height={big ? size * 2 : size}
          title={big ? "Click to make it small" : "Click to enlarge for scanning"}
          style={{ background: "#fff", borderRadius: "8px", cursor: big ? "zoom-out" : "zoom-in" }}
          onClick={() => setBig((b) => !b)}
          onError={() => setImgFailed(true)} />
      )}
      <div className="config-hint" style={{ maxWidth: "320px" }}>
        In the PixKul app on your phone, press <strong>Scan QR code</strong> and point the camera here
        {big ? "." : " (click the code to enlarge it)."}
        {/* address text only with "Show IP address" on */}
        {showAddress && info && (
          <>
            <br />Address: <strong>{info.url}</strong>
            {info.alt && (<><br />Or by name: <strong>{info.alt}</strong></>)}
          </>
        )}
      </div>
    </div>
  );
}

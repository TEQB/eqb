"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Global error:", error);
    
    fetch("/api/log-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: error.message,
        stack: error.stack,
        digest: error.digest,
        url: window.location.href,
        userAgent: navigator.userAgent,
        type: "global",
      }),
    }).catch((err) => console.error("Failed to log global error:", err));
  }, [error]);

  return (
    <html>
      <body>
        <div style={{
          display: "flex",
          minHeight: "100vh",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "1rem",
          textAlign: "center",
        }}>
          <div style={{ maxWidth: "28rem", padding: "2rem" }}>
            <p style={{ fontSize: "3rem", fontWeight: "bold", color: "rgba(0,0,0,0.2)" }}>500</p>
            <h1 style={{ marginTop: "1rem", fontSize: "1.25rem", fontWeight: "600" }}>
              Something went wrong
            </h1>
            <p style={{ marginTop: "0.5rem", fontSize: "0.875rem", color: "#6b7280" }}>
              An unexpected error occurred. Please try again or contact support if the problem persists.
            </p>
            {process.env.NODE_ENV === "development" && (
              <div style={{ marginTop: "1rem", padding: "0.75rem", backgroundColor: "#fef2f2", borderRadius: "0.5rem", textAlign: "left" }}>
                <p style={{ fontSize: "0.75rem", fontFamily: "monospace", color: "#dc2626" }}>{error.message}</p>
              </div>
            )}
            <button
              type="button"
              onClick={reset}
              style={{
                marginTop: "1.5rem",
                padding: "0.625rem 1.25rem",
                backgroundColor: "#3b82f6",
                color: "white",
                borderRadius: "1rem",
                border: "none",
                cursor: "pointer",
                fontSize: "0.875rem",
                fontWeight: "500",
              }}
            >
              Try again
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}

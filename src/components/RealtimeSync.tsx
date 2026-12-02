"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

export function RealtimeSync({ tables }: { tables: string[] }) {
  const router = useRouter();
  const supabase = createClient();

  useEffect(() => {
    // Check if WebSocket is available (iOS Safari blocks it in some contexts)
    if (typeof window !== "undefined" && typeof WebSocket === "undefined") {
      console.warn("WebSocket not available, skipping realtime sync");
      return;
    }

    try {
      const channel = supabase.channel("realtime-sync");

      tables.forEach((table) => {
        channel.on(
          "postgres_changes",
          { event: "*", schema: "public", table },
          () => {
            router.refresh();
          },
        );
      });

      channel.subscribe();

      return () => {
        supabase.removeChannel(channel);
      };
    } catch (error) {
      console.error("Failed to setup realtime sync:", error);
    }
  }, [supabase, router, tables]);

  return null;
}

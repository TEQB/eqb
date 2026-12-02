"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * useState backed by localStorage so form drafts survive navigation.
 *
 * - Without `ownerId`: value is stored as raw JSON under `key`.
 * - With `ownerId` (string): stored as { u: ownerId, v: value } and only
 *   restored for the same owner — prevents drafts leaking between users
 *   on a shared device.
 * - With `ownerId === null`: owner not yet resolved — nothing is read or
 *   written until a real owner id arrives.
 *
 * Pass an empty string key to disable persistence.
 * `clearDraft()` removes the stored value and resets to `initial`.
 */
export function usePersistentState<T>(
  key: string,
  initial: T,
  ownerId?: string | null,
): [T, React.Dispatch<React.SetStateAction<T>>, () => void] {
  const [value, setValue] = useState<T>(initial);
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const mounted = useRef(false);

  // (Re)load from storage when the key or owner scope changes.
  useEffect(() => {
    mounted.current = true;
    if (!key || typeof window === "undefined") return;
    if (ownerId === null) return; // owner unresolved — wait
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) {
        setValue(initialRef.current);
        return;
      }
      const parsed = JSON.parse(raw);
      if (ownerId === undefined) {
        setValue(parsed as T);
      } else if (
        parsed &&
        typeof parsed === "object" &&
        "u" in parsed &&
        "v" in parsed &&
        (parsed as { u: string | null }).u === ownerId
      ) {
        setValue((parsed as { v: T }).v);
      } else {
        setValue(initialRef.current);
      }
    } catch {
      setValue(initialRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ownerId]);

  // Persist on change (after mount, and never while owner is unresolved).
  useEffect(() => {
    if (!mounted.current || !key || typeof window === "undefined") return;
    if (ownerId === null) return;
    try {
      if (value === undefined) {
        window.localStorage.removeItem(key);
      } else if (ownerId === undefined) {
        window.localStorage.setItem(key, JSON.stringify(value));
      } else {
        window.localStorage.setItem(
          key,
          JSON.stringify({ u: ownerId, v: value }),
        );
      }
    } catch {
      // storage full or unavailable — ignore
    }
  }, [key, ownerId, value]);

  const clearDraft = useCallback(() => {
    try {
      if (key) window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
    setValue(initialRef.current);
  }, [key]);

  return [value, setValue, clearDraft];
}

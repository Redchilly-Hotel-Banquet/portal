"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, Loader2, Trash2, Video, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getAdminToken } from "@/lib/authSession";
import { MAX_IMAGE_BYTES, MAX_MEDIA, MAX_VIDEO_BYTES, type MediaRef } from "@/lib/housekeeping";

const authHeaders = (): Record<string, string> => {
  const token = getAdminToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

/** Shrinks a phone photo (often 8 MB or more) to about 1600 px so it uploads quickly on mobile data. */
const shrink = async (file: File): Promise<File> => {
  if (!file.type.startsWith("image/") || file.type === "image/gif") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
};

/** A stored photo or video, fetched with the staff sign-in (the files are private). */
function Thumb({ media, local, onOpen }: { media: MediaRef; local?: string; onOpen: (src: string, type: MediaRef["type"]) => void }) {
  const [src, setSrc] = useState(local ?? "");
  useEffect(() => {
    if (local) return;
    let url = "";
    let cancelled = false;
    fetch(`/api/admin/housekeeping/media?key=${encodeURIComponent(media.key)}`, { headers: authHeaders() })
      .then((res) => (res.ok ? res.blob() : Promise.reject()))
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [media.key, local]);
  return (
    <button type="button" onClick={() => src && onOpen(src, media.type)} className="relative h-20 w-20 overflow-hidden rounded-md border bg-muted" aria-label={`Open ${media.type} ${media.name}`}>
      {src ? media.type === "image" ? <img src={src} alt="" className="h-full w-full object-cover" /> : <video src={src} className="h-full w-full object-cover" muted /> : <Loader2 className="m-auto h-4 w-4 animate-spin" aria-hidden />}
      {media.type === "video" ? <Video className="absolute bottom-1 right-1 h-4 w-4 text-white drop-shadow" aria-hidden /> : null}
    </button>
  );
}

type Props = { roomId: string; media: MediaRef[]; onChange: (media: MediaRef[]) => void; readOnly?: boolean };

/** Photos and videos for an inspection: taken with the phone's camera, or chosen from its gallery. */
export function InspectionMedia({ roomId, media, onChange, readOnly }: Props) {
  const [busy, setBusy] = useState(0);
  const [view, setView] = useState<{ src: string; type: MediaRef["type"] } | null>(null);
  const locals = useRef(new Map<string, string>());
  const latest = useRef(media);
  latest.current = media;
  useEffect(() => () => locals.current.forEach((url) => URL.revokeObjectURL(url)), []);

  const add = async (files: FileList | null, kind: "image" | "video") => {
    for (const original of Array.from(files ?? [])) {
      if (latest.current.length >= MAX_MEDIA) {
        toast.error(`At most ${MAX_MEDIA} photos and videos for one inspection.`);
        break;
      }
      const file = kind === "image" ? await shrink(original) : original;
      if (file.size > (kind === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) {
        toast.error(kind === "image" ? "That photo is larger than 8 MB." : "That video is larger than 50 MB. Record a shorter one.");
        continue;
      }
      setBusy((n) => n + 1);
      try {
        const form = new FormData();
        form.append("file", file);
        form.append("room_id", roomId);
        const res = await fetch("/api/admin/housekeeping/media", { method: "POST", headers: authHeaders(), body: form });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body?.error ?? "Upload failed");
        locals.current.set(body.key, URL.createObjectURL(file));
        onChange([...latest.current, body as MediaRef]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Upload failed");
      } finally {
        setBusy((n) => n - 1);
      }
    }
  };

  return (
    <div className="space-y-2">
      {!readOnly ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" asChild>
            <label className="cursor-pointer">
              <Camera className="mr-2 h-4 w-4" aria-hidden />
              Add photo
              <input type="file" accept="image/*" multiple className="sr-only" onChange={(e) => { void add(e.target.files, "image"); e.target.value = ""; }} />
            </label>
          </Button>
          <Button type="button" variant="outline" size="sm" asChild>
            <label className="cursor-pointer">
              <Video className="mr-2 h-4 w-4" aria-hidden />
              Add video
              <input type="file" accept="video/*" className="sr-only" onChange={(e) => { void add(e.target.files, "video"); e.target.value = ""; }} />
            </label>
          </Button>
          {busy > 0 ? <span className="flex items-center text-xs text-muted-foreground"><Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden />Uploading</span> : null}
        </div>
      ) : null}
      {media.length === 0 ? (
        <p className="text-xs text-muted-foreground">{readOnly ? "No photos or videos." : "Optional. Take a photo or record a video of anything that needs attention."}</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {media.map((item) => (
            <li key={item.key} className="relative">
              <Thumb media={item} local={locals.current.get(item.key)} onOpen={(src, type) => setView({ src, type })} />
              {!readOnly ? (
                <button type="button" onClick={() => onChange(media.filter((m) => m.key !== item.key))} className="absolute -right-1.5 -top-1.5 rounded-full border bg-background p-1" aria-label={`Remove ${item.name}`}>
                  <Trash2 className="h-3 w-3" aria-hidden />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {view ? (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4" role="dialog" aria-modal onClick={() => setView(null)}>
          <button type="button" className="absolute right-4 top-4 rounded-full bg-background p-2" aria-label="Close" onClick={() => setView(null)}><X className="h-4 w-4" /></button>
          {view.type === "image" ? <img src={view.src} alt="" className="max-h-full max-w-full object-contain" onClick={(e) => e.stopPropagation()} /> : <video src={view.src} controls autoPlay className="max-h-full max-w-full" onClick={(e) => e.stopPropagation()} />}
        </div>
      ) : null}
    </div>
  );
}

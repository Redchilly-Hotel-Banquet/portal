"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { apiPost } from "@/lib/apiClient";
import { RoomPicker } from "./room-picker";
import type { Booking, CheckinContext } from "./types";
import { assignedRoomIds, errorMessage } from "./utils";
import { BOOKINGS_KEY } from "./use-bookings";

function Body({ booking, onClose }: { booking: Booking; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const query = useQuery({
    queryKey: ["change-room", booking.id],
    queryFn: () => apiPost<CheckinContext>("/admin/bookings/checkin", { action: "admin-fetch", bookingId: booking.id }, true),
    gcTime: 0,
  });
  const context = query.data;
  useEffect(() => {
    if (context) setSelected(assignedRoomIds(context));
  }, [context]);

  if (query.error) return <p className="text-sm text-destructive">{errorMessage(query.error, "Unable to load rooms.")}</p>;
  if (!context) return <Skeleton className="h-64 w-full" />;

  const current = assignedRoomIds(context);
  const unchanged = selected.length === current.length && selected.every((id) => current.includes(id));
  const limit = Math.max(Number((context.booking ?? booking).rooms_requested) || 1, 1);
  const canSave = !saving && selected.length > 0 && !unchanged && reason.trim().length > 0;

  const save = async () => {
    setSaving(true);
    try {
      await apiPost("/admin/bookings/checkin", { action: "change-room", bookingId: booking.id, roomIds: selected, reason: reason.trim() }, true);
      toast.success("Room changed");
      queryClient.invalidateQueries({ queryKey: BOOKINGS_KEY });
      onClose();
    } catch (err) {
      toast.error(errorMessage(err, "Unable to change room"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <RoomPicker
        rooms={context.availableRooms}
        selected={selected}
        onToggle={(id, checked) => setSelected((prev) => (checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id)))}
        limit={limit}
      />
      <div className="space-y-1.5">
        <Label htmlFor="room-change-reason">Reason for Change</Label>
        <Textarea id="room-change-reason" value={reason} maxLength={300} rows={3} onChange={(e) => setReason(e.target.value)} placeholder="AC not working, guest asked for a quieter room" />
      </div>
      <div className="flex justify-end">
        <Button onClick={save} disabled={!canSave}>
          {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
          {saving ? "Saving" : "Change room"}
        </Button>
      </div>
    </div>
  );
}

type Props = { booking: Booking | null; onClose: () => void };

export function ChangeRoomDialog({ booking, onClose }: Props) {
  return (
    <Dialog open={booking !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Change room</DialogTitle>
          <DialogDescription>{booking ? `${booking.guest_name} · ${booking.booking_code}` : ""}</DialogDescription>
        </DialogHeader>
        {booking ? <Body key={booking.id} booking={booking} onClose={onClose} /> : null}
      </DialogContent>
    </Dialog>
  );
}

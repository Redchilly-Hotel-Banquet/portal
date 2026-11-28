"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Circle } from "lucide-react";
import { AdminShell } from "@/components/admin/admin-shell";
import { useOutletsQuery } from "@/components/admin-bookings/use-bookings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getAdminOutlets, getAdminScopes, hasOutletAccess } from "@/hooks/useAdminAccess";
import { apiPost } from "@/lib/apiClient";
import { floorLabel } from "@/lib/floors";
import type { Template } from "@/lib/housekeeping";
import { ChecklistEditor } from "./checklist-editor";
import { InspectionForm } from "./inspection-form";

type Daily = { inspection_id: string; issues: number };
type RoomRow = { id: string; code: string; floor: string; daily: Record<string, Daily>; random: Array<{ inspection_id: string; template_id: string; title: string; issues: number }> };
type Opened = { room: RoomRow; template: Template; inspectionId?: string };

const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

function Issues({ count }: { count: number }) {
  return count > 0 ? <span className="ml-2 rounded-full bg-destructive/10 px-1.5 text-xs text-destructive">{count} issue{count === 1 ? "" : "s"}</span> : null;
}

function Rooms() {
  const outletsQuery = useOutletsQuery();
  const allowed = getAdminOutlets();
  const outlets = (outletsQuery.data ?? []).filter((o) => hasOutletAccess(allowed, o.location_key));
  const [outletPick, setOutletPick] = useState("");
  const outlet = outletPick || outlets[0]?.location_key || "";
  const [date, setDate] = useState(todayIst());
  const [open, setOpen] = useState<Opened | null>(null);

  const query = useQuery({
    queryKey: ["housekeeping", "rooms", outlet, date],
    queryFn: () => apiPost<{ rooms: RoomRow[]; templates: Template[]; today: string }>("/admin/housekeeping", { action: "rooms", outlet_id: outlet, date }, true),
    enabled: Boolean(outlet),
    refetchInterval: 30_000,
  });
  const rooms = query.data?.rooms ?? [];
  const templates = query.data?.templates ?? [];
  const daily = templates.filter((t) => t.daily);
  const random = templates.filter((t) => !t.daily);
  const isToday = date === (query.data?.today ?? todayIst());
  const floors = useMemo(() => {
    const groups = new Map<string, RoomRow[]>();
    for (const room of rooms) groups.set(room.floor || "Other", [...(groups.get(room.floor || "Other") ?? []), room]);
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  }, [rooms]);
  const total = rooms.length * daily.length;
  const done = rooms.reduce((sum, room) => sum + daily.filter((t) => room.daily[t.id]).length, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-3">
        {outlets.length > 1 ? (
          <div className="space-y-1.5">
            <Label htmlFor="hk-branch">Branch</Label>
            <Select value={outlet} onValueChange={setOutletPick}>
              <SelectTrigger id="hk-branch" className="w-52"><SelectValue placeholder="Choose branch" /></SelectTrigger>
              <SelectContent>{outlets.map((o) => <SelectItem key={o.location_key} value={o.location_key}>{o.name ?? o.location_key}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        ) : null}
        <div className="space-y-1.5">
          <Label htmlFor="hk-date">Show day</Label>
          <Input id="hk-date" type="date" value={date} max={todayIst()} onChange={(e) => e.target.value && setDate(e.target.value)} className="w-44" />
        </div>
        <p className="ml-auto text-sm tabular-nums text-muted-foreground" aria-live="polite">{done} of {total} inspections done</p>
      </div>
      {!isToday ? <p className="text-xs text-muted-foreground">Earlier days are for viewing only. An inspection can only be filled in on the day itself.</p> : null}

      {query.isLoading || !outlet ? (
        <Skeleton className="h-64 w-full" />
      ) : rooms.length === 0 ? (
        <p className="rounded-md border border-dashed p-6 text-sm text-muted-foreground">No rooms found for this branch.</p>
      ) : (
        floors.map(([floor, list]) => (
          <section key={floor} className="space-y-2">
            <h2 className="eyebrow">{floorLabel(floor)}</h2>
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {list.map((room) => (
                <li key={room.id} className="space-y-2 rounded-md border bg-card p-3">
                  <p className="font-medium">{room.code}</p>
                  <div className="grid gap-2">
                    {daily.map((t) => {
                      const mark = room.daily[t.id];
                      return (
                        <Button key={t.id} type="button" variant={mark ? "outline" : "default"} size="sm" className="justify-start" disabled={!mark && !isToday} onClick={() => setOpen({ room, template: t, inspectionId: mark?.inspection_id })}>
                          {mark ? <CheckCircle2 className="mr-2 h-4 w-4 shrink-0 text-green-600" aria-hidden /> : <Circle className="mr-2 h-4 w-4 shrink-0" aria-hidden />}
                          <span className="truncate">{t.title}</span>
                          {mark ? <Issues count={mark.issues} /> : null}
                        </Button>
                      );
                    })}
                    {room.random.map((r) => (
                      <Button key={r.inspection_id} type="button" variant="outline" size="sm" className="justify-start" onClick={() => setOpen({ room, template: templates.find((t) => t.id === r.template_id) ?? ({ id: r.template_id, key: "", title: r.title, subtitle: "", daily: false, active: true, builtin: false, sort_order: 0, sections: [] } as Template), inspectionId: r.inspection_id })}>
                        <CheckCircle2 className="mr-2 h-4 w-4 shrink-0 text-green-600" aria-hidden /><span className="truncate">{r.title}</span><Issues count={r.issues} />
                      </Button>
                    ))}
                    {isToday && random.length > 0 ? (
                      <Select value="" onValueChange={(id) => setOpen({ room, template: random.find((t) => t.id === id)! })}>
                        <SelectTrigger className="h-8 text-xs" aria-label={`Add a random inspection for room ${room.code}`}><SelectValue placeholder="Add a random inspection" /></SelectTrigger>
                        <SelectContent>{random.map((t) => <SelectItem key={t.id} value={t.id}>{t.title}</SelectItem>)}</SelectContent>
                      </Select>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      {open ? <InspectionForm key={`${open.room.id}:${open.template.id}:${open.inspectionId ?? "new"}`} room={open.room} template={open.template} inspectionId={open.inspectionId} date={query.data?.today ?? todayIst()} outlet={outlet} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

export function HousekeepingConsole() {
  // Only administrators see or change the checklists.
  const isAdmin = getAdminScopes().includes("admin");
  return (
    <AdminShell scope={["admin", "floor_manager", "housekeeping"]} title="Housekeeping" description="Inspect every room each day, add random inspections.">
      <Tabs defaultValue="rooms" className="space-y-6">
        <TabsList><TabsTrigger value="rooms">Room inspections</TabsTrigger>{isAdmin ? <TabsTrigger value="checklists">Checklists</TabsTrigger> : null}</TabsList>
        <TabsContent value="rooms" className="mt-0"><Rooms /></TabsContent>
        {isAdmin ? <TabsContent value="checklists" className="mt-0"><ChecklistEditor /></TabsContent> : null}
      </Tabs>
    </AdminShell>
  );
}

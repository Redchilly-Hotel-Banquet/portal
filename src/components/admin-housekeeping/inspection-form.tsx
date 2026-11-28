"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { apiPost } from "@/lib/apiClient";
import { getAdminUser } from "@/lib/authSession";
import { ANSWERS, ANSWER_LABEL, type Answer, type MediaRef, type Template } from "@/lib/housekeeping";
import { InspectionMedia } from "./media";

type Row = Record<string, any>;
type Entry = { answer?: Answer; remarks: string };
type Props = { room: { id: string; code: string }; template: Template; inspectionId?: string; date: string; outlet: string; onClose: () => void };

const longDate = (value: string) => new Date(`${value}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const clock = (value?: string) => (value ? new Date(value).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }) : new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }));

/** The inspection laid out like the paper checklist: room, date and supervisor on top, then the points. */
export function InspectionForm({ room, template, inspectionId, date, outlet, onClose }: Props) {
  const queryClient = useQueryClient();
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [missing, setMissing] = useState("");
  const [damaged, setDamaged] = useState("");
  const [media, setMedia] = useState<MediaRef[]>([]);

  const existing = useQuery({
    queryKey: ["housekeeping", "inspection", inspectionId],
    queryFn: () => apiPost<{ inspection: Row }>("/admin/housekeeping", { action: "get", inspection_id: inspectionId }, true),
    enabled: Boolean(inspectionId),
    gcTime: 0,
  });
  const saved = existing.data?.inspection;
  useEffect(() => {
    if (!saved) return;
    setEntries(Object.fromEntries((saved.answers as Row[]).map((a) => [a.id, { answer: a.answer, remarks: a.remarks ?? "" }])));
    setMissing(saved.missing_items ?? "");
    setDamaged(saved.damaged_items ?? "");
    setMedia(saved.media ?? []);
  }, [saved]);

  // A saved inspection shows the wording it was filled in with; a new one uses the checklist as it is now.
  const sections = useMemo(() => {
    if (!saved) return template.sections;
    const bySection = new Map<string, { id: string; text: string }[]>();
    for (const a of saved.answers as Row[]) bySection.set(a.section, [...(bySection.get(a.section) ?? []), { id: a.id, text: a.text }]);
    return Array.from(bySection.entries()).map(([title, items]) => ({ title, items }));
  }, [saved, template]);
  const items = sections.flatMap((section) => section.items);
  const fillDate = saved?.date ?? date;
  const readOnly = Boolean(saved) && saved!.date !== date;
  const unanswered = items.filter((item) => !entries[item.id]?.answer).length;
  const needNote = items.filter((item) => entries[item.id]?.answer === "no" && !entries[item.id]?.remarks.trim()).length;
  const set = (id: string, patch: Partial<Entry>) => setEntries((prev) => ({ ...prev, [id]: { remarks: "", ...prev[id], ...patch } }));
  const markAll = (answer: Answer) => setEntries((prev) => Object.fromEntries(items.map((item) => [item.id, { remarks: prev[item.id]?.remarks ?? "", answer }])));

  const save = useMutation({
    mutationFn: () => apiPost("/admin/housekeeping", { action: "save", room_id: room.id, template_id: template.id, inspection_id: inspectionId, answers: items.map((item) => ({ id: item.id, answer: entries[item.id]?.answer, remarks: entries[item.id]?.remarks ?? "" })), missing_items: missing, damaged_items: damaged, media }, true),
    onSuccess: () => {
      toast.success(`Room ${room.code}: ${template.title.toLowerCase()} saved`);
      queryClient.invalidateQueries({ queryKey: ["housekeeping", "rooms", outlet] });
      onClose();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "Unable to save the inspection"),
  });

  let number = 0;
  const supervisor = saved?.inspected_by ?? getAdminUser()?.name ?? "";
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[94vh] max-w-3xl overflow-y-auto p-4 sm:p-6">
        <header className="space-y-1 text-center">
          <p className="text-xs font-semibold tracking-widest text-muted-foreground">HOUSEKEEPING | ROOM OPERATIONS</p>
          <DialogTitle className="text-2xl font-extrabold uppercase tracking-tight">{template.title}</DialogTitle>
          <DialogDescription>{template.subtitle}</DialogDescription>
        </header>
        <dl className="grid gap-3 border-b pb-3 text-sm sm:grid-cols-3">
          <div><dt className="text-xs font-semibold uppercase text-muted-foreground">Room no.</dt><dd className="font-semibold">{room.code}</dd></div>
          <div><dt className="text-xs font-semibold uppercase text-muted-foreground">Date</dt><dd className="font-semibold">{longDate(fillDate)}</dd></div>
          <div><dt className="text-xs font-semibold uppercase text-muted-foreground">Inspecting supervisor</dt><dd className="font-semibold">{supervisor || "—"}</dd></div>
        </dl>
        {existing.isLoading && inspectionId ? (
          <Skeleton className="h-64 w-full" />
        ) : (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs italic text-muted-foreground">Mark one response for each item. Record defects, shortages or follow-up action in the remarks column.</p>
              {!readOnly ? (
                <div className="flex gap-2">
                  {ANSWERS.filter((a) => a !== "no").map((a) => <Button key={a} type="button" variant="outline" size="sm" onClick={() => markAll(a)}>All {ANSWER_LABEL[a]}</Button>)}
                </div>
              ) : null}
            </div>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full min-w-[34rem] text-sm">
                <thead>
                  <tr className="bg-slate-800 text-xs font-semibold uppercase text-white">
                    <th className="w-10 px-2 py-2 text-left">No.</th>
                    <th className="px-2 py-2 text-left">Inspection point</th>
                    {ANSWERS.map((a) => <th key={a} className="w-12 px-1 py-2 text-center">{ANSWER_LABEL[a]}</th>)}
                    <th className="w-44 px-2 py-2 text-left">Remarks / action</th>
                  </tr>
                </thead>
                {sections.map((section) => (
                  <tbody key={section.title}>
                    <tr className="bg-muted"><th colSpan={6} className="px-2 py-1.5 text-left text-xs font-bold uppercase tracking-wide">{section.title}</th></tr>
                    {section.items.map((item) => {
                      number += 1;
                      const entry = entries[item.id];
                      return (
                        <tr key={item.id} className="border-t align-middle">
                          <td className="px-2 py-2 font-semibold">{number}</td>
                          <td className="px-2 py-2">{item.text}</td>
                          {ANSWERS.map((a) => (
                            <td key={a} className="px-1 py-2 text-center">
                              <input type="radio" name={`hk-${item.id}`} className="h-5 w-5 accent-slate-800" checked={entry?.answer === a} disabled={readOnly} onChange={() => set(item.id, { answer: a })} aria-label={`${item.text}: ${ANSWER_LABEL[a]}`} />
                            </td>
                          ))}
                          <td className="px-2 py-1.5">
                            <Input value={entry?.remarks ?? ""} maxLength={200} readOnly={readOnly} onChange={(e) => set(item.id, { remarks: e.target.value })} placeholder={entry?.answer === "no" ? "Required" : ""} aria-label={`Remarks for ${item.text}`} aria-invalid={entry?.answer === "no" && !entry.remarks.trim()} className="h-8" />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                ))}
              </table>
            </div>

            <section className="space-y-2">
              <h3 className="text-sm font-bold uppercase">Exceptions &amp; follow-up</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1"><label htmlFor="hk-missing" className="text-xs font-semibold uppercase text-muted-foreground">Missing items / shortages</label><Textarea id="hk-missing" rows={3} maxLength={500} readOnly={readOnly} value={missing} onChange={(e) => setMissing(e.target.value)} /></div>
                <div className="space-y-1"><label htmlFor="hk-damaged" className="text-xs font-semibold uppercase text-muted-foreground">Damaged / defective items</label><Textarea id="hk-damaged" rows={3} maxLength={500} readOnly={readOnly} value={damaged} onChange={(e) => setDamaged(e.target.value)} /></div>
              </div>
            </section>

            <section className="space-y-2">
              <h3 className="text-sm font-bold uppercase">Photos &amp; videos</h3>
              <InspectionMedia roomId={room.id} media={media} onChange={setMedia} readOnly={readOnly} />
            </section>

            <footer className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
              <p className="text-xs text-muted-foreground" role="status">
                Inspected by <span className="font-semibold text-foreground">{supervisor || "—"}</span> · {longDate(fillDate)}{saved ? ` · ${clock(saved.updated_at)}` : ""}
                {readOnly ? " · Locked: it cannot be changed after the day it was filled in." : unanswered > 0 ? ` · ${unanswered} point${unanswered === 1 ? "" : "s"} still to answer` : needNote > 0 ? ` · ${needNote} “No” answer${needNote === 1 ? " needs" : "s need"} a remark` : ""}
              </p>
              {!readOnly ? (
                <Button onClick={() => save.mutate()} disabled={save.isPending || unanswered > 0 || needNote > 0}>
                  {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
                  {saved ? "Update inspection" : "Save inspection"}
                </Button>
              ) : (
                <Button variant="outline" onClick={onClose}>Close</Button>
              )}
            </footer>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

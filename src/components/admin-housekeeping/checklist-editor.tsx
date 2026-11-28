"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { apiPost } from "@/lib/apiClient";
import type { ChecklistSection, Template } from "@/lib/housekeeping";

const call = <T,>(body: Record<string, unknown>) => apiPost<T>("/admin/housekeeping", body, true);
const KEY = ["housekeeping", "templates-all"];
const blank = (): Template => ({ id: "", key: "", title: "", subtitle: "", daily: false, active: true, builtin: false, sort_order: 0, sections: [{ title: "", items: [{ id: "", text: "" }] }] });
const move = <T,>(list: T[], from: number, to: number) => {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
};

function Editor({ initial, onClose }: { initial: Template; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Template>(() => JSON.parse(JSON.stringify(initial)));
  const setSection = (index: number, patch: Partial<ChecklistSection>) => setDraft((d) => ({ ...d, sections: d.sections.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));

  const save = useMutation({
    mutationFn: () => call({ action: "template_save", id: draft.id || undefined, title: draft.title, subtitle: draft.subtitle, daily: draft.daily, active: draft.active, sections: draft.sections }),
    onSuccess: () => {
      toast.success("Checklist saved");
      queryClient.invalidateQueries({ queryKey: ["housekeeping"] });
      onClose();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "Unable to save the checklist"),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[94vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{initial.id ? "Edit checklist" : "New checklist"}</DialogTitle>
          <DialogDescription>Changes apply to inspections filled in from now on. Inspections already recorded keep their own wording.</DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label htmlFor="cl-title">Name</Label><Input id="cl-title" value={draft.title} maxLength={80} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="Random spot check" /></div>
            <div className="space-y-1.5"><Label htmlFor="cl-sub">Short description</Label><Input id="cl-sub" value={draft.subtitle} maxLength={160} onChange={(e) => setDraft({ ...draft, subtitle: e.target.value })} /></div>
          </div>
          <label className="flex items-start justify-between gap-4 rounded-md border p-3 text-sm">
            <span><span className="font-medium">Done every day for every room</span><span className="block text-xs text-muted-foreground">Off means a random inspection: it can be done on any room, any number of times a day.</span></span>
            <Switch checked={draft.daily} onCheckedChange={(daily) => setDraft({ ...draft, daily })} />
          </label>
          <label className="flex items-start justify-between gap-4 rounded-md border p-3 text-sm">
            <span><span className="font-medium">In use</span><span className="block text-xs text-muted-foreground">Switch off to hide it from the floor manager without deleting it.</span></span>
            <Switch checked={draft.active} onCheckedChange={(active) => setDraft({ ...draft, active })} />
          </label>

          {draft.sections.map((section, si) => (
            <section key={si} className="space-y-2 rounded-md border p-3">
              <div className="flex items-center gap-2">
                <Input value={section.title} maxLength={60} onChange={(e) => setSection(si, { title: e.target.value })} placeholder="Section name" aria-label={`Section ${si + 1} name`} className="font-medium" />
                <Button type="button" variant="ghost" size="icon" aria-label="Move section up" onClick={() => setDraft({ ...draft, sections: move(draft.sections, si, si - 1) })}><ArrowUp className="h-4 w-4" /></Button>
                <Button type="button" variant="ghost" size="icon" aria-label="Move section down" onClick={() => setDraft({ ...draft, sections: move(draft.sections, si, si + 1) })}><ArrowDown className="h-4 w-4" /></Button>
                <Button type="button" variant="ghost" size="icon" aria-label="Remove section" disabled={draft.sections.length < 2} onClick={() => setDraft({ ...draft, sections: draft.sections.filter((_, i) => i !== si) })}><Trash2 className="h-4 w-4" /></Button>
              </div>
              <ul className="space-y-1.5">
                {section.items.map((item, ii) => (
                  <li key={ii} className="flex items-center gap-2">
                    <span className="w-6 text-right text-xs text-muted-foreground">{ii + 1}</span>
                    <Input value={item.text} maxLength={140} onChange={(e) => setSection(si, { items: section.items.map((x, i) => (i === ii ? { ...x, text: e.target.value } : x)) })} placeholder="Inspection point" aria-label={`Point ${ii + 1} of ${section.title || "section"}`} />
                    <Button type="button" variant="ghost" size="icon" aria-label="Move point up" onClick={() => setSection(si, { items: move(section.items, ii, ii - 1) })}><ArrowUp className="h-4 w-4" /></Button>
                    <Button type="button" variant="ghost" size="icon" aria-label="Move point down" onClick={() => setSection(si, { items: move(section.items, ii, ii + 1) })}><ArrowDown className="h-4 w-4" /></Button>
                    <Button type="button" variant="ghost" size="icon" aria-label="Remove point" disabled={section.items.length < 2} onClick={() => setSection(si, { items: section.items.filter((_, i) => i !== ii) })}><Trash2 className="h-4 w-4" /></Button>
                  </li>
                ))}
              </ul>
              <Button type="button" variant="outline" size="sm" onClick={() => setSection(si, { items: [...section.items, { id: "", text: "" }] })}><Plus className="mr-2 h-4 w-4" aria-hidden />Add point</Button>
            </section>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => setDraft({ ...draft, sections: [...draft.sections, { title: "", items: [{ id: "", text: "" }] }] })}><Plus className="mr-2 h-4 w-4" aria-hidden />Add section</Button>

          <div className="flex justify-end">
            <Button onClick={() => save.mutate()} disabled={save.isPending || !draft.title.trim()}>
              {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}Save checklist
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Add, change, switch off or delete the inspection checklists. */
export function ChecklistEditor() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<Template | null>(null);
  const query = useQuery({ queryKey: KEY, queryFn: () => call<{ templates: Template[] }>({ action: "templates", all: true }), select: (d) => d.templates });
  const remove = useMutation({
    mutationFn: (id: string) => call({ action: "template_delete", id }),
    onSuccess: () => { toast.success("Checklist deleted"); queryClient.invalidateQueries({ queryKey: ["housekeeping"] }); },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "Unable to delete"),
  });
  if (query.isLoading) return <Skeleton className="h-48 w-full" />;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">The checklists staff fill in. Only administrators can see and change them. Add your own for random inspections.</p>
        <Button onClick={() => setEditing(blank())}><Plus className="mr-2 h-4 w-4" aria-hidden />New checklist</Button>
      </div>
      <ul className="divide-y rounded-md border">
        {(query.data ?? []).map((t) => (
          <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div>
              <p className="font-medium">{t.title}{!t.active ? <span className="ml-2 text-xs font-normal text-muted-foreground">(not in use)</span> : null}</p>
              <p className="text-xs text-muted-foreground">{t.daily ? "Every room, every day" : "Random inspection"} · {t.sections.reduce((n, s) => n + s.items.length, 0)} points</p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setEditing(t)}>Edit</Button>
              {!t.builtin ? <Button variant="ghost" size="sm" disabled={remove.isPending} onClick={() => window.confirm(`Delete "${t.title}"? Inspections already recorded stay on file.`) && remove.mutate(t.id)}>Delete</Button> : null}
            </div>
          </li>
        ))}
      </ul>
      {editing ? <Editor key={editing.id || "new"} initial={editing} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}
